'use strict';

/** 推定ポーズを確認カードの初期選択として提示する（確定はしない）。
    high / med は初期選択に入れ、カード側で「推定」と分かる表示にして利用者が直せるようにする。
    low（切り取り未確定の参考枠からの推定を含む）は選択せず、候補表示に留める。 */
function applyPoseGuess(item) {
  if (!item.selected || item.catalogId) return false;
  const { poses } = item.selected;
  if (item.chosenPose) {
    item.catalogId = poses.find(p => p.pose === item.chosenPose)?.catalog_id ?? null;
    item.poseGuessed = false;
    return !!item.catalogId;
  }
  const g = item.poseGuess;
  const usable = g && (g.conf === 'high' || (g.conf === 'med' && !g.rough));
  const p = poses.length === 1 ? poses[0]
    : usable ? poses.find(x => x.pose === g.pose) : null;
  if (!p) return false;
  item.catalogId = p.catalog_id;
  item.poseGuessed = poses.length > 1;
  return true;
}

const memberOf = item => item.selected?.member_name || item.memberName || (!item.scanConflict && item.faceMember?.name) || '';
const memberKey = name => normalizeJa(name).replace(/\s/g, '');
function chooseOutfit(item, group) {
  // 旧版の下書きで確定済みのポーズも、衣装を替えたときに引き継ぐ。
  if (!item.chosenPose && item.catalogId && !item.poseGuessed) {
    item.chosenPose = item.selected?.poses.find(p => p.catalog_id === item.catalogId)?.pose;
  }
  item.selected = group;
  item.pendingKind = '';
  item.memberName = group.member_name;
  item.catalogId = null;
  item.poseGuessed = false;
  applyPoseGuess(item);
}

// 全件の照合を先に済ませ、エラー時は選択した写真を一切書き換えない。
function applyPhotoSettings(items, kind, pose, groups) {
  const byName = new Map(groups.map(g => [memberKey(g.member_name), g]));
  const changes = items.map(item => ({ item, group: kind ? byName.get(memberKey(memberOf(item))) : item.selected }));
  const invalid = changes.filter(({ item, group }) =>
    (kind && memberOf(item) && !group) || (pose && group && !group.poses.some(p => p.pose === pose)));
  if (invalid.length) return invalid.map(change => change.item);
  for (const { item, group } of changes) {
    if (pose) item.chosenPose = pose;
    if (group) chooseOutfit(item, group);
    else if (kind) item.pendingKind = kind;
  }
  return [];
}

function mountAdd(view) {
  const { $, $$, params, active, signal, toast } = view;
  const ownerId = state.user.id;
  let completed = false;
  async function queueRegistration(payload, files, key, kind) {
    completed = true;
    clearTimeout(draftSaveTimer);
    try {
      await photoUploads.enqueue(ownerId, payload, files, key, kind);
    } catch (error) {
      completed = false;
      queueDraftSave();
      throw error;
    }
    finished('settings?uploads=1');
  }
  const fromMember = params.get('from_member') || '';
  const fromKind = fromMember ? '' : params.get('from_kind') || '';
  const context = fromMember ? { from_member: fromMember } : fromKind ? { from_kind: fromKind } : {};
  const hasContext = Boolean(fromMember || fromKind);
  const returnHref = fromMember || fromKind
    ? 'home?' + new URLSearchParams({ browse: fromMember ? 'member' : 'kind', name: fromMember || fromKind })
    : 'home';
  function addHref(values = {}) {
    const query = new URLSearchParams({ ...context, ...values });
    return query.size ? 'add?' + query : 'add';
  }
  function personalHref(member, kind, pose) {
    const values = { mode: 'personal' };
    if (member) values.member_name = member;
    if (kind) values.kind_name = kind;
    if (pose) values.pose = pose;
    return addHref(values);
  }
  let scopedCatalog;
  function getScopedCatalog() {
    const query = new URLSearchParams(fromMember
      ? { action: 'member_kinds', member: fromMember } : { action: 'kind_members', kind: fromKind });
    scopedCatalog ||= api('api/catalog.php?' + query, { signal }).then(data => data.groups).catch(error => {
      scopedCatalog = null;
      throw error;
    });
    return scopedCatalog;
  }
  let batch = [];
  /* 元画像（ソース）単位の管理。検出・判定はソース順に背景で進め、
     ユーザーはソースごとに切り取り位置を確認してから次へ進む。 */
  let sources = [];
  let framesSourceId = null;
  let framesSelectedId = null;
  let imagePickerOpen = false;

  /* ============ 追加フロー（ステップ1：写真を選ぶ） ============ */
  // カタログや OCR の文字列を innerHTML に挿入する前にエスケープする
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const escAttr = esc;
  function resetBatch() {
    batch = [];
    sources = [];
    framesSourceId = null;
    framesSelectedId = null;
    imagePickerOpen = false;
    $('#batch-list').innerHTML = '';
    $('#confirm-list').innerHTML = '';
    $('#add-step-select').classList.remove('hidden');
    $('#add-step-confirm').classList.add('hidden');
    $('#add-step-frames').classList.add('hidden');
    $('#batch-progress').classList.add('hidden');
    updateBatchProgress();
  }
  const dz = $('#add-step-select');
  ['dragover', 'dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => {
    e.preventDefault();
    dz.classList.toggle('dragover', ev === 'dragover');
    if (ev === 'drop') addFiles(e.dataTransfer.files);
  }));
  for (const selector of ['#file-input', '#file-camera']) {
    const input = $(selector);
    input.addEventListener('change', () => {
      imagePickerOpen = false;
      addFiles(input.files);
      input.value = '';
      updateBatchProgress();
    });
    input.addEventListener('cancel', () => {
      imagePickerOpen = false;
      updateBatchProgress();
      $(batch.length ? '#src-library-more' : selector === '#file-camera' ? '#src-camera' : '#src-library').focus();
    });
  }

  /** バッチ全体の進捗と「確認へ進む」ボタンの状態を更新する */
  function updateBatchProgress() {
    const bar = $('#batch-progress');
    const n = batch.length;
    const choosingImages = imagePickerOpen || n > 0;
    $('#add-center').classList.toggle('hidden', choosingImages);
    $('#image-section').classList.toggle('hidden', !choosingImages);
    $('#src-library-more').classList.toggle('hidden', n === 0);
    $('#batch-empty').classList.toggle('hidden', n > 0);
    if (!n) {
      bar.classList.add('hidden');
      updateAddActions();
      return;
    }
    const proc = batch.filter(i => i.status === 'queued' || i.status === 'processing').length;
    const decided = batch.filter(i => i.selected && i.catalogId).length;
    const rest = n - proc - decided;
    const current = batch.find(i => i.status === 'processing');
    bar.textContent = proc > 0
      ? `${n} 枚中 ${n - proc} 枚 処理完了…（${current?.statusText || '処理中…'}）`
      : `${n} 枚 · 登録できます ${decided} 枚 · 要確認 ${rest} 枚`;
    bar.classList.remove('hidden');
    updateAddActions();
  }

  function addFiles(files) {
    const images = [...files].filter(file => !file.type || file.type.startsWith('image/'));
    if (files.length > images.length) toast('画像ファイルを選んでください', 'error');
    if (!images.length) return;
    for (const f of images) {
      const id = uuid();
      const preview = URL.createObjectURL(f);
      const item = {
        id, sourceId: id, file: f, preview,
        status: 'queued', statusText: '待機中', groups: [],
        selected: null, catalogId: null, qty: 1, cleanBlob: null, ocrText: '',
        cropApplied: false, displayPreview: null,
      };
      batch.push(item);
      sources.push({
        id, file: f, preview, state: 'queued', restored: false, checked: false,
        detected: false, scannerFailed: false, origDims: null,
      });
      renderBatchItem(item);
    }
    updateBatchProgress();
    processQueue();
  }
  function removeItem(item) {
    const index = batch.indexOf(item);
    if (index < 0 || item.status === 'processing') return;
    batch.splice(index, 1);
    if (!batch.some(entry => entry.preview === item.preview)) URL.revokeObjectURL(item.preview);
    if (item.displayPreview) URL.revokeObjectURL(item.displayPreview);
    $('#batch-' + item.id)?.remove();
    /* ソースのカードが無くなったらソース自体も外す */
    const source = sources.find(entry => entry.id === item.sourceId);
    if (source && !batch.some(entry => entry.sourceId === source.id)) {
      sources = sources.filter(entry => entry !== source);
      if (framesSourceId === source.id) framesSourceId = null;
    }
    if (framesSelectedId === item.id) framesSelectedId = null;
    updateBatchProgress();
    if (!$('#add-step-frames').classList.contains('hidden')) {
      if (framesSourceId && sources.some(entry => entry.id === framesSourceId)) renderFrames();
      else if (sources.some(entry => !entry.checked)) showFrames(sources.find(entry => !entry.checked));
      else backFromFrames();
    }
    if (!$('#add-step-confirm').classList.contains('hidden')) {
      if (batch.length) renderConfirm();
      else backToSelection();
    }
  }
  const STATUS_CHIP = { crop: '切り取り中', ocr: '読み取り中', decided: '登録できます', confirm: '要確認', manual: '要確認' };
  function renderBatchItem(item) {
    const el = document.createElement('div');
    el.className = 'ax-cell'; el.id = 'batch-' + item.id;
    el.innerHTML = `<button type="button" class="ax-cell-open" aria-label="この写真を確認" disabled><img src="${escAttr(item.preview)}" alt="" loading="lazy" decoding="async"><span class="ax-cell-chip ocr">待機中</span></button><button type="button" class="ax-cell-remove" aria-label="この写真を取り除く">×</button>`;
    el.querySelector('.ax-cell-remove').addEventListener('click', e => { e.stopPropagation(); removeItem(item); });
    el.querySelector('.ax-cell-open').addEventListener('click', () => {
      /* 未確認のソースは、まず切り取り位置の確認へ案内する */
      const source = sources.find(entry => entry.id === item.sourceId);
      if (source && !source.checked) { showFrames(source); return; }
      showConfirmation();
      $('#confirm-' + item.id)?.scrollIntoView({ block: 'center' });
    });
    const next = batch[batch.indexOf(item) + 1];
    $('#batch-list').insertBefore(el, next ? $('#batch-' + next.id) : null);
  }
  function setItemStatus(item, cls, text) {
    item.statusText = text;
    updateBatchProgress();
    const el = $('#batch-' + item.id);
    if (!el) return;
    el.querySelector('.ax-cell-open').disabled = item.status === 'queued' || item.status === 'processing';
    el.querySelector('.ax-cell-remove').disabled = item.status === 'processing';
    const chip = el.querySelector('.ax-cell-chip');
    chip.className = 'ax-cell-chip ' + cls;
    /* 要確認の場所には、判定できていればメンバー名、できなければ ⚠️要確認 を出す */
    let label = STATUS_CHIP[cls] || text;
    if (cls === 'confirm' && item.faceMember) label = item.faceMember.name;
    chip.textContent = label;
    el.classList.toggle('is-decided', cls === 'decided');
  }
  let processingQueue = false;
  let batchOCR;
  /** 元画像（ソース）単位の背景パイプライン。
      検出→分割→メンバー判定・ポーズ推定をソース順に裏で進める。
      ユーザーが現在のソースの切り取り位置を確認している間に、
      次のソースの検出と判定も先行して終わらせておく。 */
  async function processQueue() {
    if (processingQueue) return;
    processingQueue = true;
    try {
      let source;
      while (!signal.aborted && (source = sources.find(entry => entry.state === 'queued'))) {
        source.state = 'working';
        try { await processSource(source); }
        catch {
          source.state = 'error';
          for (const card of cardsOf(source)) {
            if (card.status === 'queued' || card.status === 'processing') {
              card.status = 'manual';
              setItemStatus(card, 'manual', '要確認（手動で選択）');
            }
          }
        }
        refreshFrames();
        updateBatchProgress();
      }
    } finally {
      processingQueue = false;
      batchOCR = null;
      updateBatchProgress();
      refreshFrames();
      if (!$('#add-step-confirm').classList.contains('hidden') && !sheet.item) renderConfirm();
    }
  }
  function cardsOf(source) {
    return batch.filter(item => item.sourceId === source.id);
  }
  /** 1枚分の切り取りを作り、メンバー判定とポーズ推定まで済ませる。
      同じ枠で判定済みの場合は二重に走らせない。枠を補正すると
      枠オブジェクトが差し替わるため、新しい枠で判定し直される。 */
  async function judgeCard(card, orig) {
    if (card._judgedQuad === card.quad) return;
    card.status = 'processing';
    setItemStatus(card, 'ocr', '読み取り中…');
    let master;
    if (card.quad) {
      if (card.cropManual) {
        master = warpManualCard(readCropPixels(orig), card.quad);
        card.cropApplied = true;
      } else {
        master = warpForCard(card, orig, card.quad);
      }
    } else {
      master = orig;
    }
    await applyMaster(card, master);
  }
  async function processSource(source) {
    const img = await loadImg(source.preview);
    // 作業用マスター: 切り取り編集・OCR・保存の元になる画像（長辺 2000 まで）
    const orig = makeMasterCanvas(img, 2000);
    source.origDims = { w: orig.width, h: orig.height };
    if (source.restored) {
      /* 下書きから復元したソースは検出済みとして扱い、
         判定が終わっていないカードだけを判定し直す */
      source.detected = true;
      const first = cardsOf(source)[0];
      if (first) first.origDims = source.origDims;
      const pending = cardsOf(source).filter(card => card.status === 'queued');
      if (first && pending.some(card => !card.quad)) {
        const autoCropEl = $('#opt-autocrop');
        if (!autoCropEl || autoCropEl.checked) {
          setItemStatus(pending.find(card => !card.quad), 'crop', '切り取り検出中…');
          const det = await detectQuadFull(orig, { timeoutMs: 120000 }).catch(() => ({}));
          if (!sources.includes(source) || signal.aborted) return;
          if (det.scanner === false) first.cropSkipped = true;
          const quads = det.quads?.length ? det.quads : det.quad ? [det.quad] : [];
          const targets = pending.filter(card => !card.quad);
          quads.forEach((quad, i) => {
            const target = targets[i];
            if (target) { target.quad = quad; target.cropManual = false; }
            else { const sib = spawnSibling(first, quad, i); sib.status = 'queued'; }
          });
          if (!quads.length && det.loose) {
            const target = targets[0];
            if (target && !target.looseQuad) target.looseQuad = det.loose;
          }
        }
      }
      for (const card of cardsOf(source)) {
        if (!batch.includes(card) || signal.aborted) break;
        if (card.status !== 'queued') { card._judgedQuad = card.quad; continue; }
        card.origDims = source.origDims;
        card.origCanvas = orig;
        try { await judgeCard(card, orig); }
        catch { card.status = 'manual'; setItemStatus(card, 'manual', '要確認（手動で選択）'); }
        finally { card.origCanvas = null; }
      }
      source.state = 'done';
      return;
    }
    const item = cardsOf(source)[0];
    if (!item) { source.state = 'done'; return; }
    // 検出四隅は orig 座標系。元の写真の中での位置表示（ミニマップ・位置ラベル）用に寸法を残す
    item.origDims = source.origDims;
    item.origCanvas = orig;
    try {
      if (item.quad) {
        // 枠が事前に決まっている場合は検出を挟まず、そのまま判定へ進む
        source.detected = true;
        await judgeCard(item, orig);
        source.state = 'done';
        return;
      }
      const autoCropEl = $('#opt-autocrop');
      const auto = !autoCropEl || autoCropEl.checked;
      /* 検出が終わるまで読み取りには進まない。検出が0件なら従来どおり
         画像全体を1件として読み取りへ進める。
         検出中はチップと進捗表示を「切り取り中」に切り替え、走っていることを見せる */
      if (auto) setItemStatus(item, 'crop', '切り取り検出中…');
      const det = auto ? await detectQuadFull(orig, { timeoutMs: 120000 }).catch(() => ({})) : {};
      if (!sources.includes(source) || signal.aborted) return;
      if (det.scanner === false) { item.cropSkipped = true; source.scannerFailed = true; }
      item.looseQuad = null;
      /* 複数枚が写り込んでいる場合は、1枚ずつ別アイテムに分割して切り取る */
      const quads = det.quads?.length ? det.quads : det.quad ? [det.quad] : [];
      if (auto && quads.length >= 2) {
        quads.slice(1).forEach((quad, i) => spawnSibling(item, quad, i));
        item.quad = quads[0];
      } else if (auto && quads.length === 1) {
        item.quad = quads[0];
      } else if (det.loose) {
        item.looseQuad = det.loose;
      }
      source.detected = true;
      refreshFrames();
      // 分割した1枚ずつに対してメンバー読み取りとポーズ推定を行う
      for (const card of cardsOf(source)) {
        if (!batch.includes(card) || signal.aborted) break;
        card.origDims = source.origDims;
        card.origCanvas = orig;
        try { await judgeCard(card, orig); }
        catch {
          card.status = 'manual';
          setItemStatus(card, 'manual', '要確認（切り取りを調整）');
        }
        finally { card.origCanvas = null; }
      }
      source.state = 'done';
    } finally {
      item.origCanvas = null;
    }
  }
  /** 複数枚検出の2枚目以降を、同じ元画像から作る兄弟アイテムとして追加する */
  function spawnSibling(item, quad, order) {
    const s = {
      id: uuid(), sourceId: item.sourceId, file: item.file, preview: item.preview,
      status: 'processing', statusText: '読み取り中', groups: [],
      selected: null, catalogId: null, qty: 1, cleanBlob: null, ocrText: '',
      cropApplied: false, displayPreview: null, quad, origCanvas: item.origCanvas, looseQuad: null,
      origDims: item.origDims || null,
    };
    const idx = batch.indexOf(item);
    batch.splice(idx + 1 + order, 0, s);
    renderBatchItem(s);
    setItemStatus(s, 'ocr', '読み取り中…');
    return s;
  }
  /** 検出した四隅で1枚分を切り抜き、台形補正したマスターを返す。
      メンバー読み取りはこの後のフェーズでまとめて行う。 */
  function warpForCard(item, orig, quad) {
    item.quad = quad;
    const master = warpCard(orig, quad, 1424, 2032);
    item.cropApplied = true;
    item.cropManual = false;
    return master;
  }
  /** 保存用の画像を作り、Hue Vision と印字の照合から登録候補を求める。 */
  async function applyMaster(item, master) {
    item._judgedQuad = item.quad;
    item.uploadedId = null;
    item.driveUploaded = false;
    const suggestions = Promise.all([judgeFace(item, master), readPhotoLabel(item, master)]);
    item.cleanBlob = await makeStorageBlob(master).catch(() => null);
    if (item.displayPreview) URL.revokeObjectURL(item.displayPreview);
    item.displayPreview = !signal.aborted && batch.includes(item) && item.cleanBlob ? URL.createObjectURL(item.cleanBlob) : null;
    // 大きな原本に代えて保存用の縮小画像をプレビューに使う。
    if (item.displayPreview) {
      const cellImg = $('#batch-' + item.id + ' img');
      if (cellImg) cellImg.src = item.displayPreview;
    }
    try {
      item.poseGuess = null;
      const ratio = master.width / master.height;
      const cardShape = ratio >= .63 && ratio <= .77;
      if (!photosOffline && (item.cropApplied || item.looseQuad || cardShape)) await ensureFaceCascade();
      if (!photosOffline && (item.cropApplied || (cardShape && !item.looseQuad))) {
        item.poseGuess = guessPose(master);
      } else if (!photosOffline && item.looseQuad && item.origCanvas) {
        // 切り取り未確定でも、参考枠でワープしてポーズだけ推定する（信頼度は一段下げて表示）
        const rough = warpCard(item.origCanvas, item.looseQuad, 712, 1016);
        const g = guessPose(rough);
        item.poseGuess = g ? { pose: g.pose, conf: g.conf === 'high' ? 'med' : 'low', rough: true } : null;
      }
    } catch { item.poseGuess = null; }
    const [, matches] = await suggestions;
    applyScanMatches(item, matches);
  }
  /** サーバー側の Hue Vision で顔からメンバーを判定する（メイン判定）。
      結果は item.faceMember に入れる。 */
  async function judgeFace(item, master) {
    item.faceMember = null;
    if (photosOffline || signal.aborted) return;
    try {
      const c = downscaleCanvas(master, 1200);
      const blob = await canvasToBlob(c, 0.85);
      if (!blob) throw new Error('画像の変換に失敗しました。');
      const image = b64e(new Uint8Array(await blob.arrayBuffer()));
      const d = await api('../buddies-ai/vision/api?action=vision_judge_image', {
        method: 'POST', body: JSON.stringify({ image }), signal: AbortSignal.timeout(25000),
      });
      if (!d.ok) throw new Error(d.error || 'Hue Visionから判定結果を受け取れませんでした。');
      const faces = Array.isArray(d.faces) ? d.faces : [];
      if (faces.length !== 1) return;
      const top = (faces[0].top || [])[0];
      const name = String(faces[0].match || '').trim();
      if (!name) return;
      item.faceMember = { name, score: top?.cos ?? top?.score ?? null };
    } catch { /* OCR and manual correction remain available. */ }
  }
  async function readPhotoLabel(item, master) {
    item.ocrText = '';
    if (photosOffline || signal.aborted) return {};
    try {
      const read = await (batchOCR ||= openPhotoOCR().catch(() => null));
      if (!read || signal.aborted) return {};
      item.ocrText = (await read(photoFooter(master, item.cropApplied), 'block')).slice(0, 150);
      return item.ocrText ? await api('api/match.php', {
        method: 'POST', body: JSON.stringify({ text: item.ocrText }), signal: AbortSignal.timeout(10000),
      }) : {};
    } catch { return {}; }
    finally {
      if (!processingQueue) batchOCR = null;
    }
  }
  function applyScanMatches(item, d) {
    item.groups = d.groups || [];
    item.topMembers = d.top_members || [];
    const face = item.faceMember?.name;
    const printed = item.groups[0]?.member_name;
    const normalized = name => normalizeJa(name).replace(/\s/g, '');
    item.scanConflict = !!(face && printed && normalized(face) !== normalized(printed));
    if (face && !item.topMembers.some(m => normalized(m.name) === normalized(face))) {
      item.topMembers.push(item.faceMember);
    }
    const top = item.groups[0];
    const strongMatch = d.auto && top?.member_score >= .9 && top.kind_score >= .9;
    if (!item.selected && !item.pendingKind && !item.memberName && strongMatch && !item.scanConflict) {
      item.selected = item.groups[0];
    }
    applyPoseGuess(item);
    // ポーズが推定のままの間は「登録できます」にせず、要確認として見せる
    item.status = item.catalogId && !item.poseGuessed ? 'decided' : item.selected || item.groups.length || item.topMembers.length || item.catalogId ? 'confirm' : 'manual';
    setItemStatus(item, item.status, item.status === 'decided' ? '登録できます' : '要確認');
  }

  /* ============ 切り取り位置の確認（ステップ1.5） ============
     元画像ごとに、検出した切り取り位置を点線の枠で提示し、
     ユーザーが1枚ずつ確認・補正してから次へ進む。
     メンバー判定とポーズ推定は背景パイプラインが並行して進めるため、
     通常はこの確認作業の裏で終わっている。 */
  function firstUncheckedSource() {
    return sources.find(source => !source.checked) || null;
  }
  /* 1枚だけ写った画像を自動検出で切り取れたときは、切り取り位置の確認画面を挟まない
     （手順を減らす）。ずれていても確認画面の各写真の「切り取り」から直せる。
     複数枚の分割・検出できなかった画像・写真全体で取り込んだ画像は、従来どおり確認する */
  function confidentSource(source) {
    // 今まさに確認画面で見ている画像は、利用者の操作に任せる
    if (source.checked || !source.detected || source.scannerFailed || source.id === framesSourceId) return false;
    const cards = cardsOf(source);
    return cards.length === 1 && Boolean(cards[0].quad) && !cards[0].cropSkipped && !cards[0].looseQuad;
  }
  function skipConfidentFrames() {
    for (const source of sources) if (confidentSource(source)) source.checked = true;
  }
  function showFrames(source) {
    if (!source) return;
    framesSourceId = source.id;
    framesSelectedId = null;
    $('#add-step-select').classList.add('hidden');
    $('#add-step-confirm').classList.add('hidden');
    $('#add-step-frames').classList.remove('hidden');
    window.scrollTo({ top: 0 });
    renderFrames();
    updateAddActions();
  }
  function backFromFrames() {
    framesSourceId = null;
    framesSelectedId = null;
    $('#add-step-frames').classList.add('hidden');
    $('#add-step-select').classList.remove('hidden');
    window.scrollTo({ top: 0 });
    updateAddActions();
  }
  function refreshFrames() {
    if (!framesSourceId || $('#add-step-frames').classList.contains('hidden')) return;
    if (!sources.some(source => source.id === framesSourceId)) return;
    renderFrames();
    updateAddActions();
  }
  /** カードの表示用枠（確定枠→参考枠→全体枠の順に選ぶ） */
  function frameQuadOf(source, card) {
    if (card.quad) return { quad: card.quad, loose: false, whole: false };
    if (card.looseQuad) return { quad: card.looseQuad, loose: true, whole: false };
    if (source.origDims) {
      const { w, h } = source.origDims;
      return { quad: { tl: { x: 0, y: 0 }, tr: { x: w, y: 0 }, br: { x: w, y: h }, bl: { x: 0, y: h } }, loose: false, whole: true };
    }
    return null;
  }
  function renderFrames() {
    const source = sources.find(entry => entry.id === framesSourceId);
    if (!source) return;
    computePositions();
    const cards = cardsOf(source);
    const index = sources.indexOf(source);
    $('#frames-progress').textContent = sources.length > 1 ? `写真 ${index + 1} / ${sources.length} 枚目` : '';
    const judging = cards.some(card => card.status === 'queued' || card.status === 'processing');
    let status;
    if (!source.detected) status = '切り取りを検出しています…';
    else if (source.scannerFailed) status = '切り取り検出を実行できなかったため、写真全体で取り込んでいます。枠の追加や調整もできます。';
    else if (!cards.length) status = '切り取りがありません。切り取り枠を追加するか、画像の選択に戻ってください。';
    else if (cards.length === 1 && !cards[0].quad && !cards[0].looseQuad) status = '生写真を検出できませんでした。切り取り枠を追加するか、全体のまま次へ進めます。';
    else status = `${cards.length} 枚の切り取りを見つけました。枠を選ぶと調整できます。`;
    if (source.detected && cards.length) status += judging ? ' 読み取りを裏で進めています…' : ' 読み取りは完了しています。';
    $('#frames-status').textContent = status;
    const img = $('#frames-img');
    if (img.getAttribute('src') !== source.preview) img.src = source.preview;
    const stage = $('#frames-stage');
    const svg = $('#frames-svg');
    svg.innerHTML = '';
    stage.querySelectorAll('.ax-posmap-num').forEach(badge => badge.remove());
    if (source.origDims) {
      const { w, h } = source.origDims;
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      const svgNS = 'http://www.w3.org/2000/svg';
      cards.forEach((card, i) => {
        const frame = frameQuadOf(source, card);
        if (!frame) return;
        const num = card.posNum || i + 1;
        const poly = document.createElementNS(svgNS, 'polygon');
        poly.setAttribute('points', [frame.quad.tl, frame.quad.tr, frame.quad.br, frame.quad.bl]
          .map(p => `${p.x},${p.y}`).join(' '));
        poly.classList.add('ax-frame-poly');
        if (frame.loose) poly.classList.add('is-loose');
        if (card.id === framesSelectedId) poly.classList.add('is-selected');
        poly.addEventListener('click', () => selectFrame(card.id));
        svg.appendChild(poly);
        const cx = (frame.quad.tl.x + frame.quad.tr.x + frame.quad.br.x + frame.quad.bl.x) / 4 / w;
        const cy = (frame.quad.tl.y + frame.quad.tr.y + frame.quad.br.y + frame.quad.bl.y) / 4 / h;
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = 'ax-posmap-num' + (card.id === framesSelectedId ? ' is-selected' : '');
        badge.textContent = num;
        badge.style.left = (cx * 100) + '%';
        badge.style.top = (cy * 100) + '%';
        badge.setAttribute('aria-label', `${num} 枚目の切り取りを選ぶ`);
        badge.addEventListener('click', () => selectFrame(card.id));
        stage.appendChild(badge);
      });
    }
    const list = $('#frames-list');
    list.innerHTML = '';
    /* 枠リストは番号順（空間順）に並べ、ステージの番号と対応づける */
    const orderedCards = cards
      .map((card, i) => ({ card, num: card.posNum || i + 1 }))
      .sort((a, b) => a.num - b.num);
    orderedCards.forEach(({ card, num }) => {
      const frame = frameQuadOf(source, card);
      const row = document.createElement('div');
      row.className = 'ax-frame-row' + (card.id === framesSelectedId ? ' is-selected' : '');
      row.id = 'frame-row-' + card.id;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-pressed', String(card.id === framesSelectedId));
      row.setAttribute('aria-label', `${num} 枚目の切り取りを選ぶ`);
      const label = card.posLabel || (frame?.whole ? '写真全体' : frame?.loose ? '参考枠' : '切り取り');
      const state = card.status === 'processing' ? '読み取り中…'
        : card.status === 'queued' ? '読み取り待ち'
        : card.status === 'decided' ? '登録できます' : '要確認';
      row.innerHTML = `
        <span class="ax-posnum">${num}</span>
        <span class="ax-frame-main"><b>${esc(label)}</b><span class="muted">${state}</span></span>
        <button class="btn ax-frame-adjust" type="button" ${card.status === 'processing' ? 'disabled' : ''}>枠を調整</button>
        <button class="btn ghost ax-frame-remove" type="button" aria-label="${num} 枚目の切り取りを外す">外す</button>`;
      row.addEventListener('click', event => {
        if (event.target.closest('button')) return;
        selectFrame(card.id);
      });
      row.addEventListener('keydown', event => {
        if (event.target.closest('button')) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectFrame(card.id);
        }
      });
      row.querySelector('.ax-frame-adjust').addEventListener('click', () => openCropEditor(card));
      row.querySelector('.ax-frame-remove').addEventListener('click', () => removeItem(card));
      list.appendChild(row);
    });
    $('#frames-add').disabled = !source.detected;
    if (window.lucide) lucide.createIcons();
  }
  function selectFrame(cardId) {
    framesSelectedId = framesSelectedId === cardId ? null : cardId;
    renderFrames();
    if (framesSelectedId) $('#frame-row-' + framesSelectedId)?.scrollIntoView({ block: 'nearest' });
  }
  /** この写真の枠を確定して次へ進む。裏の判定が残っている場合にだけ、
      残りが終わるまで待つ表示を出す。 */
  async function advanceFrames() {
    const source = sources.find(entry => entry.id === framesSourceId);
    if (!source) { backFromFrames(); return; }
    if (source.state === 'queued' && !processingQueue) processQueue();
    const settled = () => (source.state === 'done' || source.state === 'error')
      && cardsOf(source).every(card => card.status !== 'queued' && card.status !== 'processing');
    if (!settled()) {
      showFullLoading('読み取りが終わるまで待っています…');
      const deadline = Date.now() + 120000;
      try {
        while (!settled() && !signal.aborted && sources.includes(source) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      } finally { hideFullLoading(); }
      if (!settled() && sources.includes(source) && !signal.aborted) {
        toast('読み取りが終わりませんでした。少し待ってから、もう一度「次へ」を押してください。', 'error');
        return;
      }
    }
    if (!sources.includes(source) || signal.aborted) return;
    source.checked = true;
    skipConfidentFrames();
    const next = firstUncheckedSource();
    if (next) showFrames(next);
    else showConfirmation();
  }
  $('#frames-add').addEventListener('click', () => {
    const source = sources.find(entry => entry.id === framesSourceId);
    if (!source) return;
    let target = cardsOf(source)[0];
    if (!target) {
      /* 切り取りが1枚も無い場合は、受け皿のカードを作ってからエディタを開く */
      target = {
        id: uuid(), sourceId: source.id, file: source.file, preview: source.preview,
        status: 'manual', statusText: '要確認', groups: [],
        selected: null, catalogId: null, qty: 1, cleanBlob: null, ocrText: '',
        cropApplied: false, displayPreview: null, quad: null, looseQuad: null, origDims: source.origDims,
      };
      batch.push(target);
      renderBatchItem(target);
      setItemStatus(target, 'manual', '要確認');
      updateBatchProgress();
    }
    openCropEditor(target, true);
  });
  $('#frames-back').addEventListener('click', backFromFrames);

  /* ============ 確認画面 ============ */
  function showConfirmation() {
    $('#add-step-select').classList.add('hidden');
    $('#add-step-frames').classList.add('hidden');
    $('#add-step-confirm').classList.remove('hidden');
    window.scrollTo({ top: 0 });
    renderConfirm();
  }
  function backToSelection() {
    $('#add-step-select').classList.remove('hidden');
    $('#add-step-confirm').classList.add('hidden');
    $('#add-step-frames').classList.add('hidden');
    framesSourceId = null;
    framesSelectedId = null;
    window.scrollTo({ top: 0 });
    updateAddActions();
  }
  /** 確認画面の進捗（残り件数）と登録ボタンの合計枚数を更新する */
  function updateConfirmProgress() {
    const bar = $('#confirm-progress');
    if (!bar) return;
    const remaining = batch.filter(i => !(i.selected && i.catalogId)).length;
    const unreadable = batch.filter(i => !i.cleanBlob && !['queued','processing'].includes(i.status)).length;
    const guessed = batch.filter(i => i.selected && i.catalogId && i.poseGuessed).length;
    const needKind = batch.filter(i => !i.selected).length;
    const needPose = batch.filter(i => i.selected && !i.catalogId).length;
    const totalQty = batch.reduce((a, i) => a + i.qty, 0);
    bar.classList.remove('hidden');
    bar.classList.toggle('done', !unreadable && remaining === 0 && guessed === 0);
    if (unreadable) bar.textContent = `画像を読み込めなかった写真が ${unreadable} 件あります。`;
    else if (remaining > 0) {
      if (needKind && needPose) bar.textContent = `あと ${remaining} 件、メンバー・衣装 ${needKind} 件・ポーズ ${needPose} 件の選択が必要です`;
      else if (needKind) bar.textContent = `あと ${remaining} 件、メンバー・衣装の選択が必要です`;
      else bar.textContent = `あと ${remaining} 件、ポーズの選択が必要です`;
    } else if (guessed) {
      bar.textContent = `AI推定のポーズが ${guessed} 件あります。確認するか、このまま登録できます（合計 ${totalQty} 枚）`;
    } else {
      bar.textContent = `登録できます（合計 ${totalQty} 枚）`;
    }
    updateAddActions();
  }
  const defaultPoses = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
  const bulk = $('#photo-bulk');
  const bulkKinds = $('#bulk-kind');
  const bulkPose = $('#bulk-pose');
  const bulkApply = $('#bulk-apply');
  const bulkNote = $('#bulk-note');
  const checkedPhotos = () => batch.filter(item => bulk.querySelector('[data-photo="' + item.id + '"]')?.checked);
  let bulkRequest = 0;
  function updateBulk() {
    const count = checkedPhotos().length;
    $('#bulk-all').checked = count === batch.length;
    $('#bulk-all').indeterminate = count > 0 && count < batch.length;
    bulkApply.textContent = count ? count + '枚に適用' : '写真を選んでください';
    bulkApply.disabled = !count || (!bulkKinds.value && !bulkPose.value);
  }
  $('#bulk-all').onchange = event => {
    for (const box of bulk.querySelectorAll('[data-photo]')) box.checked = event.target.checked;
    updateBulk();
  };
  bulk.addEventListener('change', () => { bulkNote.textContent = ''; updateBulk(); });
  $('#bulk-cancel').onclick = () => bulk.close();
  // キーボードが出てシートが縮んだあと、入力中の欄をシートの中で見える位置へ寄せる
  bulk.addEventListener('focusin', event => {
    if (!event.target.matches('input[type=search], select')) return;
    setTimeout(() => {
      if (bulk.open && document.activeElement === event.target) event.target.scrollIntoView({ block: 'nearest' });
    }, 350);
  });
  $('#bulk-open').onclick = async () => {
    const request = ++bulkRequest;
    bulkNote.textContent = '';
    $('#bulk-scroll').inert = false;
    $('#bulk-photos').replaceChildren();
    const poses = new Set(defaultPoses);
    batch.forEach((item, i) => {
      item.selected?.poses.forEach(p => poses.add(p.pose));
      const label = document.createElement('label');
      const name = memberOf(item) || '未選択';
      label.innerHTML = '<input type="checkbox"><img alt=""><span></span>';
      label.querySelector('input').dataset.photo = item.id;
      label.querySelector('img').src = item.displayPreview || item.preview;
      label.querySelector('span').textContent = (i+1) + ' ' + name;
      $('#bulk-photos').append(label);
    });
    bulkPose.replaceChildren(new Option('変更しない', ''), ...Array.from(poses, p => new Option(p,p)));
    bulkKinds.replaceChildren(new Option('変更しない', ''));
    bulkKinds.disabled = true;
    $('#bulk-search').value = '';
    $('#bulk-search').oninput = null;
    updateBulk();
    bulk.showModal();
    $('#bulk-scroll').scrollTop = 0;
    try {
      const kinds = [...(await api('api/catalog.php?action=kinds', { signal })).kinds].reverse();
      if (request !== bulkRequest || !bulk.open) return;
      bulkKinds.disabled = false;
      $('#bulk-search').oninput = () => {
        const terms = normalizeJa($('#bulk-search').value).split(/\s+/);
        const matches = kinds.filter(k => terms.every(t => normalizeJa(k.name).includes(t)));
        bulkKinds.replaceChildren(new Option(matches.length ? '変更しない' : '該当する衣装なし', ''),
          ...matches.map(k => new Option(k.name, k.name)));
        updateBulk();
      };
      $('#bulk-search').oninput();
    } catch { bulkNote.textContent = '衣装を読み込めませんでした。ポーズのみ変更できます。'; }
  };
  bulkApply.onclick = async () => {
    const items = checkedPhotos();
    const kind = bulkKinds.value, pose = bulkPose.value;
    if (!items.length || (!kind && !pose)) return;
    const request = bulkRequest;
    bulkApply.disabled = true;
    $('#bulk-scroll').inert = true;
    try {
      const groups = kind ? (await api('api/catalog.php?' + new URLSearchParams({ action: 'kind_members', kind }), { signal })).groups : [];
      if (!bulk.open || request !== bulkRequest || !active()) return;
      const invalid = applyPhotoSettings(items, kind, pose, groups);
      if (invalid.length) {
        bulkNote.textContent = 'カタログにない組み合わせです。対象から外すか、設定を変更してください（写真 ' +
          invalid.map(item => batch.indexOf(item)+1).join('、') + '）。';
        return;
      }
      for (const item of items) {
        item.status = item.catalogId && !item.poseGuessed ? 'decided' : 'confirm';
        setItemStatus(item, item.status, item.status === 'decided' ? '登録できます' : '要確認');
      }
      bulk.close();
      renderConfirm();
      toast(items.length + '枚に適用しました', 'success');
    } catch (err) { bulkNote.textContent = friendlyError(err); }
    finally {
      if (request === bulkRequest) {
        $('#bulk-scroll').inert = false;
        updateBulk();
      }
    }
  };
  /* ============ 元の写真の中での位置（ラベルとミニマップ） ============
     同じ元画像から分割されたアイテム同士で、検出四隅の重心から段・列を割り当てる。
     quad は orig 座標系なので origDims で正規化する。1枚だけの元画像には付けない。 */
  let posGroups = [];
  function computePositions() {
    posGroups = [];
    const bySource = new Map();
    for (const item of batch) {
      item.posLabel = null;
      item.posNum = null;
      const q = item.quad || item.looseQuad;
      if (!q || !item.origDims) continue;
      const key = item.sourceId || item.id;
      if (!bySource.has(key)) bySource.set(key, []);
      bySource.get(key).push(item);
    }
    for (const items of bySource.values()) {
      if (items.length < 2) continue;
      const entries = items.map(item => {
        const q = item.quad || item.looseQuad;
        const { w, h } = item.origDims;
        const cx = (q.tl.x + q.tr.x + q.br.x + q.bl.x) / 4 / w;
        const cy = (q.tl.y + q.tr.y + q.br.y + q.bl.y) / 4 / h;
        const ph = ((Math.hypot(q.tl.x - q.bl.x, q.tl.y - q.bl.y)
          + Math.hypot(q.tr.x - q.br.x, q.tr.y - q.br.y)) / 2) / h;
        return { item, cx, cy, h: ph, q, w, oh: h };
      });
      const assigned = assignPhotoPositions(entries);
      entries.forEach((e, i) => {
        e.item.posLabel = assigned[i].label;
        e.item.posNum = assigned[i].num;
      });
      posGroups.push({ preview: items[0].preview, entries });
    }
  }
  /** 確認リストの上に、元の写真へ番号つき枠を重ねたミニマップを出す（一括設定ボタンより上） */
  function renderPosMaps() {
    let wrap = $('#confirm-posmap');
    if (!posGroups.length) { wrap?.remove(); return; }
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'confirm-posmap';
      $('#bulk-open').before(wrap);
    }
    wrap.innerHTML = '';
    posGroups.forEach((group, gi) => {
      const fig = document.createElement('div');
      fig.className = 'ax-posmap';
      const cap = document.createElement('p');
      cap.className = 'ax-posmap-cap';
      cap.textContent = posGroups.length > 1 ? `元の写真での位置（写真${gi + 1}）` : '元の写真での位置';
      fig.appendChild(cap);
      const frame = document.createElement('div');
      frame.className = 'ax-posmap-frame';
      const img = document.createElement('img');
      img.src = group.preview;
      img.alt = '';
      frame.appendChild(img);
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', '0 0 100 100');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.classList.add('ax-posmap-svg');
      for (const e of group.entries) {
        const poly = document.createElementNS(svgNS, 'polygon');
        poly.setAttribute('points', [e.q.tl, e.q.tr, e.q.br, e.q.bl]
          .map(p => `${(p.x / e.w * 100).toFixed(1)},${(p.y / e.oh * 100).toFixed(1)}`).join(' '));
        svg.appendChild(poly);
      }
      frame.appendChild(svg);
      for (const e of group.entries) {
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = 'ax-posmap-num';
        badge.textContent = e.item.posNum;
        badge.style.left = (e.cx * 100) + '%';
        badge.style.top = (e.cy * 100) + '%';
        badge.setAttribute('aria-label', `${e.item.posLabel}のカードへ移動`);
        badge.addEventListener('click', () => {
          $('#confirm-' + e.item.id)?.scrollIntoView({ block: 'center', behavior: preferredScrollBehavior() });
        });
        frame.appendChild(badge);
      }
      fig.appendChild(frame);
      wrap.appendChild(fig);
    });
  }
  function renderConfirm() {
    computePositions();
    renderPosMaps();
    $('#bulk-open').classList.toggle('hidden', batch.length < 2);
    $('#bulk-open').disabled = batch.some(item => ['queued','processing'].includes(item.status));
    const wrap = $('#confirm-list');
    const positions = new Map([...wrap.children].map((card, index) => [card.id, index]));
    wrap.innerHTML = '';
    // 初回は要確認を先にし、編集を始めた後は写真の位置を維持する。
    const position = item => positions.get('confirm-' + item.id) ?? Infinity;
    const ordered = [...batch].sort((a, b) =>
      position(a) - position(b) || Number(Boolean(a.selected && a.catalogId)) - Number(Boolean(b.selected && b.catalogId)));
    ordered.forEach(item => {
      // ポーズが推定のままのカードは、確認できるよう開いた状態で出す
      const ready = !!(item.cleanBlob && item.selected && item.catalogId) && !item.poseGuessed;
      const expanded = !ready || item.expanded === true;
      const el = document.createElement('div');
      el.className = 'ax-item' + (ready ? '' : ' needs-input');
      el.id = 'confirm-' + item.id;
      if (!expanded) {
        const poseName = item.selected.poses.find(p => p.catalog_id === item.catalogId)?.pose || '';
        el.innerHTML = `
          <button class="ax-collapsed-head" data-a="edit" type="button">
            <img class="ax-mini" src="${escAttr(item.displayPreview || item.preview)}" alt="" loading="lazy" decoding="async">
            <span class="ax-col-main"><b>${esc(item.selected.member_name)}</b> ・ ${esc(item.selected.kind_name)}<br>
            <span class="muted">${item.posLabel ? esc(item.posLabel) + ' ・ ' : ''}${esc(poseName)} ・ ${item.qty} 枚${item.cleanBlob ? '' : ' ・ 画像なし'}</span></span>
            <span class="ax-col-badge">決定</span>
          </button>`;
        el.querySelector('[data-a="edit"]').addEventListener('click', () => {
          item.expanded = true;
          renderConfirm();
          $('#confirm-' + item.id)?.scrollIntoView({ block: 'center' });
        });
        wrap.appendChild(el);
        return;
      }
      const memberVal = item.selected ? item.selected.member_name
        : (item.memberName || (!item.scanConflict && item.faceMember?.name) || '未選択');
      const fromFace = !item.selected && !item.memberName && item.faceMember && !item.scanConflict;
      el.innerHTML = `
        <div class="ax-review-head">
          <button class="ax-photo" data-a="crop" type="button" aria-label="切り取りを調整">
            <img src="${escAttr(item.displayPreview || item.preview)}" alt="" decoding="async">
            <span class="ax-thumb-tag">切り取り</span>
          </button>
          <div class="ax-fields">
            <button class="ax-field" data-a="pick-member" type="button">
              <span class="ax-field-label">メンバー</span>
              <span class="ax-field-val">${esc(memberVal)}${fromFace ? '<span class="ax-field-tag">AI</span>' : ''}</span>
              <i data-lucide="chevron-down"></i>
            </button>
            <button class="ax-field" data-a="pick-kind" type="button">
              <span class="ax-field-label">衣装</span>
              <span class="ax-field-val">${item.selected ? esc(item.selected.kind_name) : item.pendingKind ? esc(item.pendingKind) : item.groups.length ? `候補を見る（${item.groups.length}件）` : '衣装を選ぶ'}</span>
              <i data-lucide="chevron-down"></i>
            </button>
          </div>
        </div>
        ${item.posLabel ? `<p class="ax-posline"><span class="ax-posnum">${item.posNum}</span><span>${esc(item.posLabel)}</span></p>` : ''}
        ${item.scanConflict && !item.selected ? '<p class="ax-face-note">顔と印字の候補が異なります。写真に合う候補を選んでください。</p>' : ''}
        ${item.cropSkipped && !item.cropApplied ? '<p class="ax-face-note">切り取り検出を実行できなかったため、写真全体で取り込んでいます。「切り取り」から手動で調整できます。</p>' : ''}
        ${hasContext && !item.selected && !photosOffline ? '<button class="ax-backlink photo-context-candidates" data-a="context" type="button">コレクションのページから候補を選ぶ</button>' : ''}
        <div class="ax-poses-area"></div>
        <div class="ax-qtyrow">
          <span class="ax-field-label">枚数</span>
          <div class="ax-qty">
            <button class="ax-qty-btn" data-a="minus" type="button" aria-label="枚数を1枚減らす"${item.qty <= 1 ? ' disabled' : ''}>−</button>
            <button class="ax-qty-num" data-a="num" type="button" aria-label="枚数 ${item.qty}枚、枚数を入力">${item.qty}</button>
            <button class="ax-qty-btn" data-a="plus" type="button" aria-label="枚数を1枚増やす"${item.qty >= 999 ? ' disabled' : ''}>＋</button>
          </div>
        </div>
        ${!item.cleanBlob ? '<p class="error">画像を読み込めませんでした。切り取りを調整するか、写真を外してください。</p>' : ''}
        <div class="ax-tools"></div>`;
      wrap.appendChild(el);
      renderPoses(item, el);
      const syncQty = () => {
        const num = el.querySelector('[data-a="num"]');
        num.textContent = item.qty;
        num.setAttribute('aria-label', '枚数 ' + item.qty + '枚、枚数を入力');
        el.querySelector('[data-a="minus"]').disabled = item.qty <= 1;
        el.querySelector('[data-a="plus"]').disabled = item.qty >= 999;
      };
      el.querySelector('[data-a="minus"]').addEventListener('click', () => { item.qty = Math.max(1, item.qty - 1); syncQty(); updateConfirmProgress(); });
      el.querySelector('[data-a="plus"]').addEventListener('click', () => { item.qty = Math.min(999, item.qty + 1); syncQty(); updateConfirmProgress(); });
      el.querySelector('[data-a="num"]').addEventListener('click', () => openTenkey(item.qty, v => { item.qty = v; syncQty(); updateConfirmProgress(); }));
      el.querySelector('[data-a="crop"]').addEventListener('click', () => openCropEditor(item));
      el.querySelector('[data-a="pick-member"]').addEventListener('click', () => openKindPicker(item, 'member'));
      el.querySelector('[data-a="pick-kind"]').addEventListener('click', () => openKindPicker(item, 'kind'));
      el.querySelector('[data-a="context"]')?.addEventListener('click', () => openKindPicker(item, 'context'));
      renderItemTools(item, el);
    });
    updateConfirmProgress();
    if (window.lucide) lucide.createIcons();
  }
  function renderPoses(item, el) {
    const area = el.querySelector('.ax-poses-area');
    area.innerHTML = '';
    const lab = document.createElement('div');
    lab.className = 'ax-label';
    lab.textContent = 'ポーズ';
    area.appendChild(lab);
    const poses = item.selected?.poses || defaultPoses.map(pose => ({ pose }));
    const selectedPose = item.selected ? poses.find(p => p.catalog_id === item.catalogId)?.pose : item.chosenPose;
    const seg = document.createElement('div');
    seg.className = 'ax-poseseg';
    poses.forEach(p => {
      const b = document.createElement('button');
      b.type = 'button';
      const isGuess = !item.chosenPose && item.poseGuess?.pose === p.pose && (!item.catalogId || item.poseGuessed);
      b.className = 'ax-posebtn' + (selectedPose === p.pose ? ' selected' : '') + (isGuess ? ' guessed' : '');
      b.textContent = isGuess && !item.catalogId ? p.pose + '（候補）' : p.pose;
      b.setAttribute('aria-pressed', String(selectedPose === p.pose));
      b.addEventListener('click', () => {
        item.chosenPose = p.pose;
        item.catalogId = p.catalog_id ?? null;
        item.poseGuessed = false;
        item.expanded = true;
        el.classList.toggle('needs-input', !item.catalogId);
        item.status = item.catalogId ? 'decided' : 'confirm';
        setItemStatus(item, item.status, item.catalogId ? '登録できます' : '要確認');
        renderPoses(item, el);
        area.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
        updateConfirmProgress();
      });
      seg.appendChild(b);
    });
    area.appendChild(seg);
    if (item.selected && item.chosenPose && !item.catalogId) {
      const warning = document.createElement('p');
      warning.className = 'error';
      warning.textContent = 'この衣装には「' + item.chosenPose + '」がありません。ポーズを選び直してください。';
      area.append(warning);
    }
    if (item.poseGuessed) {
      const note = document.createElement('p');
      note.className = 'ax-posenote';
      note.textContent = '写真から推定したポーズです。タップして変更できます。';
      area.appendChild(note);
    }
  }
  /* ============ 種別ピッカー（ボトムシート） ============
     候補・「名前だけ読めた」時のメンバー種別・全体検索を1つのシートに統合 */
  const sheet = { item: null, mode: 'cands', member: null, searchGroups: null, request: 0, openerAction: null };
  function showKindSheet() {
    const dialog = $('#kind-sheet');
    dialog.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    if (!dialog.open) dialog.showModal();
    dialog.focus({ preventScroll: true });
  }
  function setSheetBusy(busy) {
    $('#kind-sheet-list').setAttribute('aria-busy', String(busy));
  }
  function setSheetLoading() {
    setSheetBusy(true);
    $('#kind-sheet-list').innerHTML = '<p class="muted ax-sheet-loading" role="status">読み込み中…</p>';
  }
  function setSheetMessage(text) {
    setSheetBusy(false);
    $('#kind-sheet-list').textContent = text;
  }
  let _allMembers = null;
  async function loadAllMembers() {
    if (_allMembers) return _allMembers;
    try {
      const d = await api('api/catalog.php?action=members');
      const arr = d.members || d || [];
      _allMembers = arr.map(m => typeof m === 'string'
        ? { name: m, gen: 0, grad: 0 }
        : { name: m.name || m.member_name, kana: m.kana, grad: Number(m.graduated || 0) })
        .filter(m => m.name)
        .sort((a, b) => (a.grad - b.grad) || Boolean(b.kana) - Boolean(a.kana)
          || (a.kana || a.name).localeCompare(b.kana || b.name, 'ja'));
    } catch { return null; }
    return _allMembers;
  }
  function setSheetTitle() {
    const members = sheet.mode === 'members';
    const byName = members || (sheet.mode === 'context' && fromKind);
    $('#kind-sheet-title').textContent = byName ? 'メンバーを選ぶ' : '衣装を選ぶ';
    $('#kind-sheet-q').placeholder = members ? '名前・ふりがなで検索' : byName ? 'メンバー名で検索' : '衣装名で検索';
    $('#kind-sheet-q').setAttribute('aria-label', byName ? 'メンバーを検索' : '衣装を検索');
    $('#kind-sheet-back').classList.toggle('hidden', members);
  }
  function openKindPicker(item, start) {
    // シート内からの遷移（戻る等）では、元のカード側の操作を保持する。
    if (!$('#kind-sheet').open) sheet.openerAction = document.activeElement?.dataset?.a || null;
    sheet.item = item;
    sheet.request++;
    sheet.baseMode = null;
    sheet.searchGroups = null;
    sheet.mode = 'cands'; sheet.member = null;
    $('#kind-sheet-q').value = '';
    $('#kind-sheet-list').scrollTop = 0;
    if (start === 'context') {
      sheet.mode = 'context';
      sheet.contextGroups = null;
      setSheetTitle();
      $('#kind-sheet-chips').replaceChildren();
      $('#kind-sheet-note').textContent = '';
      setSheetLoading();
      showKindSheet();
      const request = sheet.request;
      getScopedCatalog().then(groups => {
        if (request !== sheet.request) return;
        sheet.contextGroups = groups;
        renderSheetList();
      }).catch(() => {
        if (request === sheet.request) setSheetMessage('カタログを読み込めませんでした。開き直して再試行してください。');
      });
      return;
    }
    if (start === 'member') {
      sheet.mode = 'members';
      setSheetTitle();
      $('#kind-sheet-chips').innerHTML = '';
      setSheetLoading();
      showKindSheet();
      const request = sheet.request;
      loadAllMembers().then(list => {
        if (request !== sheet.request) return;
        if (list) renderSheetList();
        else setSheetMessage('メンバーを読み込めませんでした。画面を開き直してください。');
      });
      return;
    }
    if (start === 'kind') {
      const eff = (item.selected && item.selected.member_name) || item.memberName || (item.faceMember && item.faceMember.name);
      if (eff && (item.selected || item.memberName || (!item.groups.length && !item.scanConflict))) {
        showKindSheet();
        setSheetMember(eff);
        return;
      }
      if (!item.groups.length && !item.topMembers?.length) {
        openKindPicker(item, 'member');
        return;
      }
    }
    setSheetTitle();
    const chips = $('#kind-sheet-chips');
    const tops = item.topMembers || [];
    chips.innerHTML = tops.map(m =>
      `<button type="button" class="ax-chip" data-member="${escAttr(m.name)}" aria-pressed="false">${esc(m.name)} の種別</button>`).join('');
    chips.querySelectorAll('.ax-chip').forEach(ch =>
      ch.addEventListener('click', () => setSheetMember(ch.dataset.member)));
    showKindSheet();
    if (!item.groups.length && tops.length) setSheetMember(tops[0].name);
    else { markSheetChips(); renderSheetList(); }
  }
  function closeKindPicker() {
    const it = sheet.item;
    const openerAction = sheet.openerAction;
    const dialog = $('#kind-sheet');
    if (!it && !dialog.open) return;
    sheet.item = null;
    sheet.openerAction = null;
    sheet.request++;
    if (dialog.open) dialog.close();
    dialog.classList.add('hidden');
    document.body.style.overflow = '';
    setSheetBusy(false);
    if (it) {
      renderConfirm();
      // カードは再描画されるため、開いた操作と同じボタンへフォーカスを戻す。
      const card = $('#confirm-' + it.id);
      const target = (openerAction && card?.querySelector(`[data-a="${openerAction}"]`))
        || card?.querySelector('[data-a="pick-kind"], [data-a="edit"]');
      target?.focus({ preventScroll: true });
    }
  }
  function markSheetChips() {
    $('#kind-sheet-chips').querySelectorAll('.ax-chip').forEach(ch => {
      const active = sheet.mode === 'member' && ch.dataset.member === sheet.member;
      ch.classList.toggle('active', active);
      ch.setAttribute('aria-pressed', String(active));
    });
  }
  async function setSheetMember(name) {
    const item = sheet.item;
    if (!item) return;
    const request = ++sheet.request;
    sheet.mode = 'member'; sheet.member = name; sheet.searchGroups = null;
    $('#kind-sheet-q').value = '';
    $('#kind-sheet-note').textContent = '';
    setSheetTitle();
    markSheetChips();
    if (!(item._kbMember === name && item._kbKinds)) {
      setSheetLoading();
      try {
        const d = await api('api/catalog.php?action=member_kinds&member=' + encodeURIComponent(name));
        if (request !== sheet.request) return;
        let groups = d.groups || [];
        if (!groups.length) {
          /* 顔判定の名前は「遠藤 理子」のように空白入りで返ることがあるため、空白なしでも試す */
          const alt = name.replace(/[\s　]/g, '');
          if (alt && alt !== name) {
            const d2 = await api('api/catalog.php?action=member_kinds&member=' + encodeURIComponent(alt));
            if (request !== sheet.request) return;
            if ((d2.groups || []).length) { groups = d2.groups; sheet.member = alt; markSheetChips(); }
          }
        }
        item._kbMember = name;
        // カタログの種別ID順を使い、衣装名に含まれる年や曲番号で順位を混ぜない。
        item._kbKinds = groups.sort((a, b) => Number(b.kind_id) - Number(a.kind_id));
      } catch {
        if (request !== sheet.request) return;
        setSheetMessage('衣装を読み込めませんでした。画面を開き直してください。');
        return;
      }
    }
    if (item.pendingKind) {
      const match = item._kbKinds.find(g => g.kind_name === item.pendingKind && memberKey(g.member_name) === memberKey(name));
      if (match) { pickKind(match); return; }
      toast('このメンバーの衣装を選び直してください。', 'error');
      item.pendingKind = '';
    }
    renderSheetList();
  }
  function sheetSource() {
    if (sheet.mode === 'cands') return sheet.item.groups || [];
    if (sheet.mode === 'member') return sheet.item._kbKinds || [];
    if (sheet.mode === 'context') return sheet.contextGroups || [];
    return sheet.searchGroups || [];
  }
  function renderSheetList() {
    const item = sheet.item;
    if (!item) return;
    const rawQuery = $('#kind-sheet-q').value.trim();
    if (sheet.mode === 'members') {
      const q = normalizeJa(rawQuery).replace(/\s+/g, '');
      const all = _allMembers || [];
      const searchText = name => normalizeJa(name).replace(/\s+/g, '');
      const list = all.filter(m => !q || searchText(m.name).includes(q) || searchText(m.kana).includes(q));
      $('#kind-sheet-note').textContent = 'メンバーを選んでください';
      const wrapM = $('#kind-sheet-list');
      wrapM.innerHTML = '';
      let section;
      list.forEach(m => {
        if (section !== m.grad) {
          section = m.grad;
          const heading = document.createElement('h3');
          heading.className = 'picker-member-heading';
          heading.textContent = section ? '卒業メンバー' : '在籍メンバー';
          wrapM.append(heading);
        }
        const c = document.createElement('button');
        c.type = 'button';
        c.className = 'ax-cand';
        if ((item.selected?.member_name || item.memberName) === m.name) c.setAttribute('aria-current', 'true');
        c.innerHTML = `<span class="ax-cand-name">${esc(m.name)}</span>`;
        c.addEventListener('click', () => pickMember(m.name));
        wrapM.appendChild(c);
      });
      if (!list.length) wrapM.innerHTML = '<p class="muted ax-sheet-loading" role="status">見つかりませんでした</p>';
      setSheetBusy(false);
      return;
    }
    const src = sheetSource();
    const terms = normalizeJa(rawQuery).split(/\s+/).filter(Boolean);
    const list = sheet.mode === 'search' ? src : src.filter(g => terms.every(term =>
      normalizeJa(sheet.mode === 'context' && fromKind ? g.member_name : g.kind_name).includes(term)));
    $('#kind-sheet-note').textContent =
      sheet.mode === 'cands' ? `読み取り候補 ${src.length} 件` :
      sheet.mode === 'member' ? `${sheet.member} の種別 ${src.length} 件` :
      sheet.mode === 'context' ? `${fromMember || fromKind} · ${src.length} 件` :
      sheet.searchGroups ? `検索結果 ${src.length} 件` : '種別名を入力して検索できます';
    const wrap = $('#kind-sheet-list');
    wrap.innerHTML = '';
    list.forEach(g => {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'ax-cand' + (item.selected === g ? ' selected' : '');
      if (item.selected === g) c.setAttribute('aria-current', 'true');
      c.innerHTML = sheet.mode === 'member'
        ? `<span class="ax-radio"></span><span class="ax-cand-name">${esc(g.kind_name)}<span class="ax-cand-kind">${esc(g.member_name)}</span></span>`
        : `<span class="ax-radio"></span><span class="ax-cand-name">${esc(g.member_name)}<span class="ax-cand-kind">${esc(g.kind_name)}</span></span>${g.score ? `<span class="ax-score">${Math.round(g.score * 100)}%</span>` : ''}`;
      c.addEventListener('click', () => pickKind(g));
      wrap.appendChild(c);
    });
    if (!list.length) {
      wrap.innerHTML = '<p class="muted ax-sheet-loading" role="status">一致する候補がありません</p>';
    }
    if (rawQuery && sheet.mode === 'cands') {
      const s = document.createElement('button');
      s.type = 'button';
      s.className = 'ax-sheet-searchrow';
      s.textContent = `「${$('#kind-sheet-q').value.trim()}」で全体から検索する`;
      s.addEventListener('click', () => doSheetSearch($('#kind-sheet-q').value.trim()));
      wrap.appendChild(s);
    }
    setSheetBusy(false);
  }
  async function doSheetSearch(q) {
    if (!q || !sheet.item) return;
    const request = ++sheet.request;
    if (sheet.mode !== 'search') sheet.baseMode = sheet.mode;
    sheet.mode = 'search';
    setSheetTitle();
    markSheetChips();
    setSheetBusy(true);
    $('#kind-sheet-list').innerHTML = '<p class="muted ax-sheet-loading" role="status">検索中…</p>';
    try {
      const d = await api('api/catalog.php?action=search&q=' + encodeURIComponent(q));
      if (request !== sheet.request) return;
      sheet.searchGroups = d.groups || [];
    } catch {
      if (request === sheet.request) setSheetMessage('検索できませんでした。もう一度お試しください。');
      return;
    }
    renderSheetList();
  }
  function pickMember(name) {
    const item = sheet.item;
    if (!item) return;
    item.memberName = name;
    if (item.selected && item.selected.member_name !== name) {
      item.pendingKind = item.selected.kind_name;
      item.selected = null;
      item.catalogId = null;
      item.poseGuessed = false;
    }
    if (!item.selected) item.status = 'member';
    setSheetMember(name);
  }
  function pickKind(g) {
    const item = sheet.item;
    if (!item) return;
    chooseOutfit(item, g);
    item.expanded = true;
    closeKindPicker();
    $('#confirm-' + item.id)?.scrollIntoView({ block: 'nearest' });
  }
  $('#kind-sheet-close').addEventListener('click', closeKindPicker);
  $('#kind-sheet-back').addEventListener('click', () => {
    if (sheet.item) openKindPicker(sheet.item, 'member');
  });
  $('#kind-sheet').addEventListener('cancel', event => {
    event.preventDefault();
    closeKindPicker();
  });
  $('#kind-sheet').addEventListener('click', event => {
    if (event.target === event.currentTarget) closeKindPicker();
  });
  // 画面遷移側が dialog を直接閉じた場合も、開閉状態とスクロール固定をそろえる。
  $('#kind-sheet').addEventListener('close', () => {
    const dialog = $('#kind-sheet');
    if (dialog.open) return;
    dialog.classList.add('hidden');
    document.body.style.overflow = '';
    setSheetBusy(false);
    if (sheet.item) {
      sheet.item = null;
      sheet.openerAction = null;
      sheet.request++;
    }
  });
  let _sheetDeb = null;
  bindSearchInput($('#kind-sheet-q'), () => {
    clearTimeout(_sheetDeb);
    const q = $('#kind-sheet-q').value.trim();
    if (['members', 'member', 'context'].includes(sheet.mode)) { renderSheetList(); return; }
    renderSheetList();
    if (!q) {
      if (sheet.mode === 'search') { sheet.request++; sheet.mode = sheet.baseMode || 'cands'; markSheetChips(); renderSheetList(); }
      return;
    }
    /* 入力に合わせて全体検索もリアルタイムで走らせる */
    _sheetDeb = setTimeout(() => {
      if ($('#kind-sheet-q').value.trim() === q && q) doSheetSearch(q);
    }, 350);
  });
  $('#kind-sheet-q').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && sheet.mode === 'cands') {
      e.preventDefault();
      doSheetSearch($('#kind-sheet-q').value.trim());
    }
  });

  /* 確認アイテム下部の補助ツール（読み取りの再試行・除外） */
  function renderItemTools(item, el) {
    const area = el.querySelector('.ax-tools');
    let html = '';
    if (!photosOffline && !item.selected) html += '<button class="btn ax-retry" type="button"><i data-lucide="refresh-cw"></i>もう一度読み取る</button>';
    area.innerHTML = html + '<button class="btn ghost ax-drop-photo" type="button"><i data-lucide="x"></i>この写真を外す</button>';
    area.querySelector('.ax-drop-photo').addEventListener('click', () => removeItem(item));
    const retryBtn = area.querySelector('.ax-retry');
    if (retryBtn) retryBtn.addEventListener('click', async () => {
      if (processingQueue || batchSaving || item.status === 'processing') return;
      retryBtn.disabled = true;
      retryBtn.textContent = '読み取り中…';
      item.status = 'processing';
      updateConfirmProgress();
      try {
        const source = makeMasterCanvas(await loadImg(item.preview), 2000);
        const master = item.quad ? warpManualCard(readCropPixels(source), item.quad) : source;
        await applyMaster(item, master);
      } catch { item.status = 'manual'; }
      renderConfirm();
      $('#confirm-' + item.id)?.scrollIntoView({ block: 'center' });
    });
  }

  /* ============ 一括保存 ============ */
  function setSavingState(phase, text) {
    const overlay = $('#saving');
    if (!overlay) return;
    overlay.classList.remove('hidden', 'is-saving', 'is-done', 'is-error');
    overlay.classList.add('is-' + phase);
    overlay.setAttribute('aria-busy', String(phase === 'saving'));
    const t = $('#saving-text');
    if (t) { t.setAttribute('role', phase === 'error' ? 'alert' : 'status'); t.textContent = text; }
    const actions = $('#saving-actions');
    if (actions) actions.classList.toggle('hidden', phase !== 'error');
    if (phase === 'error') {
      if (window.lucide) lucide.createIcons();
      $('#saving-retry')?.focus({ preventScroll: true });
    }
  }
  // Keep the same operation ID when a response is lost and the same batch is retried.
  const collectionOperations = new Map();
  async function addCollectionItems(items) {
    const payload = JSON.stringify(items);
    if (!collectionOperations.has(payload)) collectionOperations.set(payload, uuid());
    const operation_id = collectionOperations.get(payload);
    if (addDraftActive) await persistAddDraft();
    const result = await api('api/holdings.php', {
      method: 'POST', body: JSON.stringify({ action: 'add', operation_id, items }),
    });
    collectionOperations.delete(payload);
    return result;
  }

  // Used only to compare duplicate images. If it fails, registration continues:
  // the server keeps an existing pose image when the new one is attached.
  async function holdingsWithImages() {
    try {
      const { holdings } = await api('api/holdings.php?action=list', { signal, cache: 'no-store' });
      return holdings.filter(holding => holding.drive_file_id);
    } catch (err) {
      if (signal.aborted) throw err;
      return [];
    }
  }

  // Quantities go to the server before any Google Drive work, so a Drive
  // failure can never lose them. Items with images are marked image_pending.
  function pendingQuantities(items, entries) {
    const pending = new Set(entries.map(entry => entry.index));
    return items.map(({ catalog_id, quantity }, i) =>
      pending.has(i) ? { catalog_id, quantity, image_pending: true } : { catalog_id, quantity });
  }

  // Attach images after the quantity is saved. Never throws: a failure here
  // affects only the images. Returns 'queued' when the background queue took
  // them, 'failed' when some images were not saved (already reported), else 'saved'.
  async function saveImagesAfter(payload, entries, kind) {
    if (!entries.length) return 'saved';
    $('#saving').classList.add('hidden');
    try {
      if (!hasPhotoDrive()) await requirePhotoDrive();
    } catch {}
    if (photoUploads.available()) {
      try {
        await photoUploads.enqueue(ownerId, payload, entries, null, kind, true);
        return 'queued';
      } catch {}
    }
    let failed = 0;
    for (const [i, entry] of entries.entries()) {
      const item = payload.items ? payload.items[entry.index] : payload;
      try {
        setSavingState('saving', `画像を保存しています…（${i + 1}/${entries.length}）`);
        item.drive_file_id ||= await reserveDrivePhoto();
        if (!entry.uploaded) await uploadDrivePhoto(item.drive_file_id, entry.blob, entry.name);
        await post('api/holdings.php', photoUploads.attachBody(payload, entry.index)).catch(err => {
          if (err.data?.error !== 'pose_image_exists') throw err;
        });
      } catch (err) {
        failed++;
        if (err.message === 'drive_required') setPhotoDriveConnected(false);
      }
    }
    $('#saving').classList.add('hidden');
    if (!failed) return 'saved';
    toast(`所持枚数は登録しました。画像${failed}枚を保存できませんでした。あとからコレクションで画像を追加できます。`, 'error');
    return 'failed';
  }

  let batchSaving = false;
  async function saveAll() {
    if (batchSaving) return;
    const opener = document.activeElement;
    batchSaving = true;
    updateAddActions();
    try { await saveSelectedBatch(opener); }
    finally { batchSaving = false; updateAddActions(); }
  }
  async function saveSelectedBatch(opener) {
    if (manualCropping || !batch.length || batch.some(i => i.status === 'queued' || i.status === 'processing')) return;
    if (photosOffline) { toast('下書きを保存し、通信が戻ってから登録してください。', 'error'); return; }
    $('#save-error').textContent = '';
    $('#save-error').classList.add('hidden');
    if (batch.some(i => !i.cleanBlob)) {
      toast('画像を読み込めなかった写真を確認してください。', 'error');
      return;
    }
    const missing = batch.find(i => !i.catalogId);
    if (missing) {
      $('#save-error').textContent = 'メンバー・衣装・ポーズが未選択の写真があります。';
      $('#save-error').classList.remove('hidden');
      toast('メンバー・衣装・ポーズが未選択の写真があります。', 'error');
      $('#confirm-' + missing.id)?.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center' });
      return;
    }
    const total = batch.length;
    const quantity = batch.reduce((sum, item) => sum + item.qty, 0);
    try {
      const existing = await holdingsWithImages();
      if (!active()) return;
      const choices = await choosePhotoImages(existing, batch.map(item => {
        const pose = item.selected.poses.find(p => Number(p.catalog_id) === Number(item.catalogId)).pose;
        const labels = [item.selected.member_name, item.selected.kind_name, pose];
        return { id: item.id, key: photoPoseKey(...labels), catalogId: item.catalogId,
          label: labels.join(' ・ '), blob: item.cleanBlob };
      }), signal);
      if (!choices || !active()) {
        batchSaving = false;
        updateAddActions();
        if (active() && opener?.isConnected) opener.focus({ preventScroll: true });
        return;
      }
      setSavingState('saving', `所持枚数を登録しています…（${total}件）`);
      const items = [];
      const entries = [];
      batch.forEach((item, i) => {
        const entry = { catalog_id: item.catalogId, quantity: item.qty };
        if (choices.has(item.id)) {
          Object.assign(entry, choices.get(item.id));
          if (item.uploadedId) entry.drive_file_id = item.uploadedId;
          const pose = item.selected.poses.find(p => Number(p.catalog_id) === Number(item.catalogId))?.pose;
          entries.push({ index: i, name: [item.selected.member_name, item.selected.kind_name, pose].join('_'),
            blob: item.cleanBlob, uploaded: Boolean(item.uploadedId && item.driveUploaded) });
        }
        items.push(entry);
      });
      await addCollectionItems(pendingQuantities(items, entries));
      await clearCompletedDraft('photos');
      setSavingState('done', `所持枚数を登録しました（${quantity}枚）`);
      await new Promise(r => setTimeout(r, 300));
      const images = await saveImagesAfter({ action: 'add', operation_id: uuid(), items }, entries, 'photos');
      $('#saving').classList.add('hidden');
      if (images !== 'failed') toast(images === 'queued' ? '所持枚数を登録しました。画像はこのあと保存します。' : '登録しました', 'success');
      finished(images === 'queued' ? 'settings?uploads=1' : undefined);
    } catch (err) {
      if (err.message === 'drive_required') setPhotoDriveConnected(false);
      const msg = friendlyError(err);
      setSavingState('error', '保存できませんでした。' + msg);
      $('#save-error').textContent = msg;
      $('#save-error').classList.remove('hidden');
    }
  }
  $('#saving-close').addEventListener('click', () => $('#saving').classList.add('hidden'));
  const savingRetry = $('#saving-retry');
  if (savingRetry) savingRetry.addEventListener('click', saveAll);



  /* ============ カタログ登録 ============ */
  const manual = {
    stage: 'kinds', kind: '', kinds: null, groups: null, selected: [], openMembers: new Set(),
    kindLimit: 24, request: 0, error: null, retry: null,
    poses: new Map(), cart: new Map(), images: new Map(), previews: new Map(),
  };
  function removeManualPreview(id) {
    const url = manual.previews.get(id);
    if (url) URL.revokeObjectURL(url);
    manual.previews.delete(id);
  }
  function removeManualImage(id) {
    removeManualPreview(id);
    manual.images.delete(id);
    manualCropJobs.delete(id);
  }
  /* カタログから付けた画像も、写真から追加するときと同じく生写真の部分を自動で切り抜く。
     結果は保存用の画像（blob）と枠（quad）で持ち、四隅は切り取り編集で直せる。
     検出できない・ライブラリを読めない場合は、従来どおり画像全体を使う */
  const manualCropJobs = new Map();
  async function autoCropManualImage(id, image) {
    const url = URL.createObjectURL(image.file);
    try {
      const original = makeMasterCanvas(await loadImg(url), 2000);
      const det = await detectQuadFull(original, { timeoutMs: 60000 }).catch(() => ({}));
      if (manual.images.get(id) !== image) return;
      const quad = det.quads?.[0] || det.quad || null;
      if (quad) {
        image.blob = await makeStorageBlob(warpManualCard(readCropPixels(original), quad));
        image.quad = quad;
        image.crop = 'auto';
      } else image.crop = 'none';
    } catch {
      if (manual.images.get(id) === image) image.crop = 'none';
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  function startManualCrop(id, image, onDone) {
    image.crop = 'working';
    const job = autoCropManualImage(id, image).finally(() => {
      if (manualCropJobs.get(id) === job) manualCropJobs.delete(id);
      if (manual.images.get(id) !== image) return;
      removeManualPreview(id);
      onDone?.();
      if (addDraftActive) queueDraftSave();
    });
    manualCropJobs.set(id, job);
    return job;
  }
  function resetManualImages() {
    for (const id of manual.previews.keys()) removeManualPreview(id);
    manual.images.clear();
    manualCropJobs.clear();
  }
  function setMode(manualMode) {
    $('#manual-pane').classList.toggle('hidden', !manualMode);
    $('#add-step-select').classList.toggle('hidden', manualMode);
    if (manualMode) {
      $('#add-step-confirm').classList.add('hidden');
      window.scrollTo({ top: 0 });
    }
    updateAddActions();
  }
  function openImagePicker(selector) {
    imagePickerOpen = true;
    updateBatchProgress();
    $(selector).click();
  }
  $('#src-library').addEventListener('click', () => openImagePicker('#file-input'));
  $('#src-library-more').addEventListener('click', () => openImagePicker('#file-input'));
  $('#src-camera').addEventListener('click', () => openImagePicker('#file-camera'));
  mountTextAdd(view, addCollectionItems, returnHref);
  $('#btn-add-manual').addEventListener('click', openManual);
  bindSearchInput($('#m-q'), () => {
    manual.kindLimit = 24;
    renderManualSelection();
  });
  $('#m-more-kinds').addEventListener('click', () => {
    const previousLimit = manual.kindLimit;
    manual.kindLimit += 24;
    renderManualSelection();
    $$('#m-results button')[previousLimit]?.focus();
  });

  function openManual() {
    const wasOpen = !$('#manual-pane').classList.contains('hidden');
    if (!active()) return;
    setMode(true);
    if (!wasOpen && !manual.kind && fromKind && !manual.kinds && !manual.cart.size) {
      openManualMembers(fromKind);
      return;
    }
    renderManualSelection();
    if (manual.stage === 'kinds' && !manual.kinds) loadManualKinds();
  }
  function showManualPickerError(err, retry) {
    const status = $('#m-picker-status');
    status.textContent = err;
    if (!retry) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ghost';
    button.textContent = '再試行';
    button.addEventListener('click', retry);
    status.after(button);
    button.dataset.manualRetry = '1';
  }
  async function loadManualKinds() {
    manual.error = null;
    manual.retry = null;
    renderManualSelection();
    if (photosOffline) {
      manual.error = 'カタログを見るには通信が必要です。';
      renderManualSelection();
      return;
    }
    const request = ++manual.request;
    try {
      const result = await api('api/catalog.php?action=kinds', { signal });
      if (request !== manual.request || signal.aborted) return;
      manual.kinds = result.kinds.reverse();
      renderManualSelection();
    } catch (err) {
      if (request !== manual.request || signal.aborted) return;
      manual.error = friendlyError(err);
      manual.retry = loadManualKinds;
      renderManualSelection();
    }
  }
  async function openManualMembers(kind, exact) {
    if (manual.kind !== kind) manual.openMembers.clear();
    manual.kind = kind;
    $('#m-member-search').value = '';
    manual.stage = 'members';
    manual.groups = null;
    manual.error = null;
    manual.retry = null;
    $('#m-q').value = '';
    renderManualSelection();
    $('#m-step').focus();
    if (photosOffline) {
      manual.error = 'カタログを見るには通信が必要です。';
      renderManualSelection();
      return;
    }
    const request = ++manual.request;
    try {
      const groups = kind === fromKind ? await getScopedCatalog()
        : (await api('api/catalog.php?' + new URLSearchParams({ action: 'kind_members', kind }), { signal })).groups;
      if (request !== manual.request || signal.aborted) return;
      manual.groups = groups;
      manual.openMembers = new Set(groups.map(group => group.member_id).filter(id => manual.openMembers.has(id)));
      const preferred = groups.find(group => group.member_name === (exact?.member || fromMember));
      if (preferred) manual.openMembers.add(preferred.member_id);
      if (preferred && exact) {
        const pose = preferred.poses.find(entry => entry.pose === exact.pose);
        if (pose) manual.poses.set(pose.catalog_id, 1);
        if (exact.pose && !pose) $('#m-error').textContent = 'このポーズはカタログに登録されていません。';
      }
      if (groups.length) showManualPoses();
      else renderManualSelection();
    } catch (err) {
      if (request !== manual.request || signal.aborted) return;
      manual.error = friendlyError(err);
      manual.retry = () => openManualMembers(kind, exact);
      renderManualSelection();
    }
  }
  function openManualKinds() {
    manual.request++;
    manual.cart = queuedSelection();
    manual.stage = 'kinds';
    manual.kind = '';
    manual.groups = null;
    manual.error = null;
    manual.retry = null;
    manual.selected = [];
    manual.openMembers.clear();
    manual.poses.clear();
    manual.kindLimit = 24;
    $('#m-q').value = '';
    $('#m-error').textContent = '';
    if (manual.kinds) renderManualSelection();
    else loadManualKinds();
    renderManualCart();
    $('#m-step').focus();
  }
  function showManualPoses() {
    manual.stage = 'poses';
    manual.selected = manual.groups;
    renderManualSelection();
    $('#m-selected').focus();
  }
  $('#m-change-kind').addEventListener('click', openManualKinds);
  $('#m-change-members').addEventListener('click', openManualKinds);
  function renderManualSelection() {
    const choosingKind = manual.stage === 'kinds';
    const editingPoses = manual.stage === 'poses';
    $('#m-picker').classList.toggle('hidden', editingPoses);
    $('#m-detail').classList.toggle('hidden', !editingPoses);
    if (editingPoses) {
      renderManualPoses();
      updateManualActions();
      return;
    }
    $('#m-picker').querySelector('[data-manual-retry]')?.remove();
    $('#m-step').textContent = choosingKind ? '種別を選ぶ' : 'メンバー一覧';
    $('#m-change-kind').classList.toggle('hidden', choosingKind);
    $('#m-picker-kind').classList.toggle('hidden', choosingKind);
    $('#m-picker-kind').textContent = manual.kind;
    $('#m-q').placeholder = choosingKind ? '衣装・シリーズを検索' : '名前を検索';
    $('#m-q').setAttribute('aria-label', choosingKind ? '種別を検索' : 'メンバーを検索');
    $('#m-personal').classList.toggle('hidden', photosOffline);
    $('#m-personal').href = personalHref(fromMember || params.get('member'), manual.kind || fromKind, params.get('pose'));
    const tokens = normalizeJa($('#m-q').value).split(/\s+/).filter(Boolean);
    const results = $('#m-results');
    results.replaceChildren();
    const options = choosingKind ? manual.kinds : manual.groups;
    const matches = (options || []).filter(option => {
      const name = normalizeJa(choosingKind ? option.name : option.member_name);
      return tokens.every(token => name.includes(token));
    });
    $('#m-picker-status').textContent = options === null ? 'カタログを読み込んでいます…'
      : matches.length ? '' : '一致する候補がありません。';
    if (manual.error) showManualPickerError(manual.error, manual.retry);
    $('#m-more-kinds').classList.toggle('hidden', !choosingKind || matches.length <= manual.kindLimit);
    if (choosingKind) {
      for (const { name } of matches.slice(0, manual.kindLimit)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ax-cand';
        button.textContent = name;
        button.addEventListener('click', () => openManualMembers(name));
        results.append(button);
      }
    }
    updateManualActions();
  }
  function filterManualMembers() {
    const query = normalizeJa($('#m-member-search').value).trim();
    for (const member of $$('#m-poses details')) {
      member.classList.toggle('hidden', !normalizeJa(member.dataset.member).includes(query));
    }
  }
  bindSearchInput($('#m-member-search'), filterManualMembers);
  function renderManualPoses() {
    $('#m-selected').textContent = manual.kind;
    const list = $('#m-poses');
    list.replaceChildren();
    for (const group of manual.selected) {
      const member = document.createElement('details');
      member.className = 'manual-member-poses';
      member.dataset.member = group.member_name;
      member.open = manual.openMembers.has(group.member_id);
      member.addEventListener('toggle', () => {
        if (!member.isConnected) return;
        if (member.open) manual.openMembers.add(group.member_id);
        else manual.openMembers.delete(group.member_id);
      });
      const name = document.createElement('summary');
      name.textContent = group.member_name;
      const total = document.createElement('span');
      total.className = 'muted manual-member-total';
      const updateTotal = () => {
        const count = group.poses.reduce((sum, pose) => sum + (manual.poses.get(pose.catalog_id) || 0), 0);
        total.textContent = count ? count + '枚' : '';
      };
      name.append(total);
      member.append(name);
      const bulk = document.createElement('button');
      bulk.type = 'button';
      bulk.className = 'btn ghost manual-member-bulk';
      bulk.textContent = '未選択を各1枚';
      const canFill = () => group.poses.some(({ catalog_id }) => !manual.poses.has(catalog_id) && !manual.cart.has(catalog_id));
      bulk.addEventListener('click', () => {
        for (const { catalog_id } of group.poses) {
          if (!manual.poses.has(catalog_id) && !manual.cart.has(catalog_id)) manual.poses.set(catalog_id, 1);
        }
        renderManualPoses();
        $('#m-poses details[open] summary')?.focus();
        updateManualActions();
      });
      member.append(bulk);
      for (const { catalog_id: id, pose } of group.poses) {
        const row = document.createElement('div');
        row.className = 'manual-pose-row';
        row.innerHTML = `<strong>${esc(pose)}</strong><div class="manual-photo-actions">
          <input type="file" accept="image/*" hidden>
          <button class="manual-photo-button" type="button">
            <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7m3 4h6m-3-3v6M3 17l5-5 4 4 2-2 7 5"/><circle cx="8" cy="8" r="1"/></svg>
            <img alt="" hidden>
          </button>
        </div><div class="ax-qty">
          <button class="ax-qty-btn" type="button" data-change="-1" aria-label="${esc(pose)}を1枚減らす">−</button>
          <button class="ax-qty-num" type="button">${manual.poses.get(id) || 0}</button>
          <button class="ax-qty-btn" type="button" data-change="1" aria-label="${esc(pose)}を1枚増やす">＋</button>
        </div>`;
        const number = row.querySelector('.ax-qty-num');
        const setQty = qty => {
          if (qty === 0) {
            if (manual.poses.delete(id) && !manual.cart.has(id)) {
              removeManualImage(id);
              renderPhoto();
            }
          } else manual.poses.set(id, qty);
          number.textContent = qty;
          number.setAttribute('aria-label', pose + ' ' + qty + '枚、枚数を入力');
          row.querySelector('[data-change="-1"]').disabled = qty === 0;
          row.querySelector('[data-change="1"]').disabled = qty === 999;
          row.classList.toggle('selected', qty > 0);
          updateTotal();
          bulk.disabled = !canFill();
          updateManualActions();
        };
        const renderPhoto = bindManualPhoto(row, id, pose, setQty);
        for (const button of row.querySelectorAll('[data-change]')) {
          button.addEventListener('click', () => setQty((manual.poses.get(id) || 0) + Number(button.dataset.change)));
        }
        number.addEventListener('click', () => openTenkey(manual.poses.get(id) || 0, qty => setQty(Math.min(999, qty)), 0));
        setQty(manual.poses.get(id) || 0);
        member.append(row);
      }
      list.append(member);
    }
    filterManualMembers();
  }
  const manualPhotoDialog = $('#m-photo-dialog');
  $('#m-photo-close').addEventListener('click', () => manualPhotoDialog.close());
  manualPhotoDialog.addEventListener('close', () => $('#m-photo-preview').removeAttribute('src'));
  function bindManualPhoto(row, id, pose, setQty) {
    const input = row.querySelector('input[type=file]');
    const choose = row.querySelector('.manual-photo-button');
    const preview = choose.querySelector('img');
    const icon = choose.querySelector('svg');
    function renderPhoto() {
      const image = manual.images.get(id);
      const file = image ? image.blob || image.file : null;
      const working = image?.crop === 'working';
      choose.setAttribute('aria-label', pose + (working ? 'の画像を切り抜いています' : file ? 'の画像を確認・変更' : 'に画像を付ける'));
      choose.title = choose.getAttribute('aria-label');
      choose.classList.toggle('has-image', Boolean(file));
      choose.classList.toggle('is-cropping', working);
      choose.setAttribute('aria-busy', String(working));
      preview.hidden = !file;
      icon.toggleAttribute('hidden', Boolean(file));
      if (file) {
        if (!manual.previews.has(id)) manual.previews.set(id, URL.createObjectURL(file));
        preview.src = manual.previews.get(id);
      } else preview.removeAttribute('src');
    }
    renderPhoto();
    choose.addEventListener('click', () => {
      if (!manual.images.has(id)) { input.click(); return; }
      const image = manual.images.get(id);
      if (image.crop === 'working') { toast('生写真の部分を切り抜いています。少しお待ちください。'); return; }
      $('#m-photo-title').textContent = pose + 'の画像';
      $('#m-photo-preview').src = preview.src;
      $('#m-photo-crop-note').textContent = image.crop === 'auto' ? '生写真の部分を自動で切り抜きました。'
        : image.crop === 'manual' ? '切り抜く範囲を調整済みです。'
        : '生写真を検出できなかったため、画像全体を使います。切り抜く範囲を手で合わせることもできます。';
      $('#m-photo-crop').onclick = () => {
        manualPhotoDialog.close();
        openCropEditor({
          id: 'manual-' + id, sourceId: 'manual-' + id, manualId: id, status: 'manual',
          preview: URL.createObjectURL(image.file), quad: image.quad || null, cropApplied: Boolean(image.quad),
          onCropped: renderPhoto,
        });
      };
      $('#m-photo-replace').onclick = () => { manualPhotoDialog.close(); input.click(); };
      $('#m-photo-remove').onclick = () => {
        manualPhotoDialog.close();
        removeManualImage(id);
        renderPhoto();
        renderManualCart();
      };
      manualPhotoDialog.setAttribute('tabindex', '-1');
    manualPhotoDialog.showModal();
    manualPhotoDialog.focus({ preventScroll: true });
    });
    input.addEventListener('change', () => {
      const file = input.files[0];
      input.value = '';
      if (!file || (file.type && !file.type.startsWith('image/'))) {
        if (file) toast('画像ファイルを選んでください', 'error');
        return;
      }
      removeManualPreview(id);
      const image = { file };
      manual.images.set(id, image);
      if (!manual.poses.has(id) && !manual.cart.has(id)) setQty(1);
      startManualCrop(id, image, () => {
        renderPhoto();
        if (image.crop === 'none') toast(pose + 'は生写真を検出できなかったため、画像全体を使います。画像をタップすると範囲を調整できます。');
      });
      renderPhoto();
      renderManualCart();
    });
    return renderPhoto;
  }
  function updateManualActions() {
    $('#m-queue').disabled = manual.poses.size === 0;
    updateAddActions();
  }
  function queuedSelection() {
    const items = new Map(manual.cart);
    for (const group of manual.selected) {
      for (const p of group.poses) {
        if (!manual.poses.has(p.catalog_id)) continue;
        const current = items.get(p.catalog_id);
        items.set(p.catalog_id, {
          catalog_id: p.catalog_id,
          label: [group.member_name, group.kind_name, p.pose].join(' ・ '),
          filename: [group.member_name, group.kind_name, p.pose].join('_'),
          poseKey: photoPoseKey(group.member_name, group.kind_name, p.pose),
          quantity: (current?.quantity || 0) + manual.poses.get(p.catalog_id),
        });
      }
    }
    return items;
  }
  function renderManualCart() {
    $('#m-cart').classList.toggle('hidden', manual.cart.size === 0);
    const list = $('#m-cart-items');
    list.replaceChildren();
    for (const [id, entry] of manual.cart) {
      const row = document.createElement('li');
      const hasImage = manual.images.has(id);
      row.innerHTML = `<span>${esc(entry.label)} <strong>${entry.quantity}枚</strong></span>
        <div class="manual-cart-actions">
          ${hasImage ? `<button type="button" class="btn ghost" data-remove-image aria-label="${esc(entry.label)}の画像を外す">画像を外す</button>` : ''}
          <button type="button" class="btn ghost" data-remove-entry aria-label="${esc(entry.label)}を登録リストから外す">外す</button>
        </div>`;
      row.querySelector('[data-remove-image]')?.addEventListener('click', () => {
        removeManualImage(id);
        renderManualSelection();
        renderManualCart();
      });
      row.querySelector('[data-remove-entry]').addEventListener('click', () => {
        manual.cart.delete(id);
        if (!manual.poses.has(id)) {
          removeManualImage(id);
          renderManualSelection();
        }
        renderManualCart();
      });
      list.append(row);
    }
    updateManualActions();
  }
  $('#m-queue').addEventListener('click', openManualKinds);
  let manualSaving = false;
  async function registerManual() {
    if (manualSaving) return;
    if (photosOffline) { toast('下書きを保存し、通信が戻ってから登録してください。', 'error'); return; }
    const selection = [...queuedSelection().values()];
    if (!selection.length) return;
    const opener = document.activeElement;
    manualSaving = true;
    $('#manual-pane').inert = true;
    updateAddActions();
    $('#m-error').textContent = '';
    try {
      if (manualCropJobs.size) {
        setSavingState('saving', '画像を切り抜いています…');
        await Promise.allSettled([...manualCropJobs.values()]);
        if (!active()) return;
      }
      const existing = selection.some(entry => manual.images.has(entry.catalog_id)) ? await holdingsWithImages() : [];
      if (!active()) return;
      $('#saving').classList.add('hidden');
      const choices = await choosePhotoImages(existing, selection.filter(e => manual.images.has(e.catalog_id)).map(entry => {
        const image = manual.images.get(entry.catalog_id);
        return { id: entry.catalog_id, catalogId: entry.catalog_id, key: entry.poseKey, label: entry.label, blob: image.blob || image.file };
      }), signal);
      if (!choices || !active()) {
        $('#manual-pane').inert = false;
        manualSaving = false;
        updateManualActions();
        if (active() && opener?.isConnected) opener.focus({ preventScroll: true });
        return;
      }
      setSavingState('saving', '所持枚数を登録しています…');
      const items = [];
      const entries = [];
      const unreadable = [];
      for (const { catalog_id, quantity, label, filename } of selection) {
        const item = { catalog_id, quantity };
        const image = choices.has(catalog_id) && manual.images.get(catalog_id);
        if (image) {
          const uploaded = Boolean(image.uploadedId && image.driveUploaded);
          const blob = uploaded ? null : image.blob || await storageBlobFromFile(image.file).catch(() => null);
          if (!active()) return;
          if (uploaded || blob) {
            Object.assign(item, choices.get(catalog_id));
            if (image.uploadedId) item.drive_file_id = image.uploadedId;
            entries.push({ index: items.length, name: filename || label.replaceAll(' ・ ', '_'), blob, uploaded });
          } else unreadable.push(label);
        }
        items.push(item);
      }
      await addCollectionItems(pendingQuantities(items, entries));
      await clearCompletedDraft('manual');
      const images = await saveImagesAfter({ action: 'add', operation_id: uuid(), items }, entries, 'manual');
      if (unreadable.length) toast(`所持枚数は登録しました。${unreadable.join('、')}の画像は読み込めませんでした。`, 'error');
      else if (images !== 'failed') toast(images === 'queued' ? '所持枚数を登録しました。画像はこのあと保存します。' : 'コレクションに登録しました', 'success');
      finished(images === 'queued' ? 'settings?uploads=1' : undefined);
    } catch (err) {
      if (err.message === 'drive_required') setPhotoDriveConnected(false);
      const message = friendlyError(err);
      $('#m-error').textContent = message;
      toast(message, 'error');
      revealFeedback($('#m-error'));
    } finally {
      $('#saving').classList.add('hidden');
      $('#manual-pane').inert = false;
      manualSaving = false;
      updateManualActions();
    }
  }

  /* ============ 画像なしで登録した写真への添付 ============ */
  async function openAttach(id) {
    $('#add-step-select').classList.add('hidden');
    $('#attach-pane').classList.remove('hidden');
    const field = $('#attach-file');
    const button = $('#attach-save');
    const image = $('#attach-preview');
    const error = $('#attach-error');
    field.disabled = true;
    button.disabled = true;
    image.classList.add('hidden');
    image.removeAttribute('src');
    error.textContent = '';
    $('#attach-card').textContent = '対象の写真を読み込んでいます…';
    let holding;
    let preview;
    let uploadedId;
    // 付け替え作業中の画像も下書きとして端末に自動保存する。
    const attachDraftKey = 'add-attach-draft:' + state.user.id;
    let restoredAttachFile = null;
    try {
      const { holdings } = await api('api/holdings.php?action=list');
      holding = holdings.find(h => String(h.id) === id && !h.drive_file_id);
      if (!holding) throw new Error('画像を付けられる登録が見つかりません。');
      $('#attach-card').textContent = [holding.member_name, holding.kind_name, holding.pose, `${holding.quantity}枚`].join(' ・ ');
      field.disabled = false;
    } catch (err) {
      field.disabled = true;
      button.disabled = true;
      $('#attach-card').textContent = '';
      error.textContent = (err.status ? friendlyError(err) : err.message) + ' 一覧へ戻って、もう一度開いてください。';
      return;
    }
    try {
      const savedAttach = await idbGet(attachDraftKey);
      if (savedAttach && savedAttach.saved <= Date.now() - offlineLifetime) {
        await idbDelete(attachDraftKey).catch(() => {});
        refreshDraftDot();
      } else if (savedAttach && String(savedAttach.holdingId) === id && savedAttach.file) {
        restoredAttachFile = savedAttach.file;
        syncFilePicker(field, restoredAttachFile);
        preview = URL.createObjectURL(savedAttach.file);
        image.classList.remove('hidden');
        image.src = preview;
        button.disabled = false;
        $('#attach-draft-status').textContent = '下書きを復元しました。';
      }
    } catch {}
    field.addEventListener('change', () => {
      if (preview) URL.revokeObjectURL(preview);
      uploadedId = null;
      restoredAttachFile = null;
      preview = field.files[0] ? URL.createObjectURL(field.files[0]) : null;
      image.classList.toggle('hidden', !preview);
      if (preview) image.src = preview;
      button.disabled = !preview;
      error.textContent = '';
      (async () => {
        try {
          if (field.files[0]) await idbSet(attachDraftKey, { saved: Date.now(), holdingId: id, file: field.files[0] });
          else await idbDelete(attachDraftKey);
        } catch {}
        refreshDraftDot();
      })();
    });
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = field.disabled = true;
      if (!await requirePhotoDrive()) {
        button.disabled = field.disabled = false;
        return;
      }
      error.textContent = '';
      setSavingState('saving', 'Google Driveに保存しています…');
      try {
        const blob = await storageBlobFromFile(field.files[0] || restoredAttachFile);
        if (photoUploads.available() && !uploadedId) {
          await queueRegistration({ action: 'attach', id: holding.id },
            [{ blob, name: [holding.member_name, holding.kind_name, holding.pose].join('_') }], attachDraftKey);
          return;
        }
        uploadedId ||= await reserveDrivePhoto();
        await uploadDrivePhoto(uploadedId, blob, [holding.member_name, holding.kind_name, holding.pose].join('_'));
        await api('api/holdings.php', {
          method: 'POST',
          body: JSON.stringify({ action: 'attach', id: holding.id, drive_file_id: uploadedId }),
        });
        await idbDelete(attachDraftKey).catch(() => {});
        refreshDraftDot();
        finished();
      } catch (err) {
        if (err.message === 'drive_required') setPhotoDriveConnected(false);
        error.textContent = err.data?.error === 'holding_changed' ? 'この記録は別の画面で変更されました。一覧から開き直してください。' : friendlyError(err);
        $('#saving').classList.add('hidden');
        button.disabled = field.disabled = false;
      }
    });
  }
  // A draft belongs to the authenticated account and stays on this browser.
  // 下書きは常に自動保存する。draftLive は「保存済み下書きが今の作業状態と
  // 対応している」ことを示し、開いた直後の未再開の下書きを自動保存で
  // 上書き・消去しないための印。
  let addDraftActive = false;
  let knownAddDraft;
  let draftSig;
  let draftLive = true;
  let draftSaveTimer = 0;
  const draftKey = () => 'add-draft:' + ownerId;
  const draftNote = () => $('#add-draft-status');
  async function getAddDraft() {
    try {
      const draft = await idbGet(draftKey());
      if (draft && draft.saved <= Date.now() - offlineLifetime) {
        await idbDelete(draftKey());
        return null;
      }
      return draft;
    } catch { return null; }
  }
  function showAddDraftActions() {
    // 保存・再開・削除の手動ボタンは自動保存と再開バナーに置き換えた。
    // 要素とイベントは旧版との混在に備えて残し、表示だけ止める。
    $('#add-draft-save').classList.add('hidden');
    $('#add-draft-resume').classList.add('hidden');
    $('#add-draft-delete').classList.add('hidden');
    updateDraftBanner();
  }
  function updateDraftBanner() {
    const banner = $('#add-resume-banner');
    if (!banner) return;
    const show = Boolean(knownAddDraft) && !draftLive
      && $('#personal-pane').classList.contains('hidden')
      && $('#attach-pane').classList.contains('hidden');
    banner.classList.toggle('hidden', !show);
    if (show && knownAddDraft.saved) {
      const d = new Date(knownAddDraft.saved);
      $('#add-resume-meta').textContent = `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} に保存した、作業の途中の内容です。`;
    }
  }
  function buildAddDraft() {
    const manualMode = !$('#manual-pane').classList.contains('hidden');
    const common = { saved: Date.now(), operations: [...collectionOperations] };
    const draft = manualMode ? {
      ...common, kind: 'manual', q: $('#m-q').value, selectedGroups: manual.selected,
      stage: manual.stage, kindName: manual.kind, groups: manual.groups, openMembers: [...manual.openMembers],
      poses: [...manual.poses], cart: [...manual.cart], images: [...manual.images],
    } : {
      ...common, kind: 'photos', confirm: !$('#add-step-confirm').classList.contains('hidden'),
      autoCrop: $('#opt-autocrop').checked,
      items: batch.map(({
        id, sourceId, file, cleanBlob, status, selected, catalogId, qty, chosenPose, pendingKind, cropApplied, cropSkipped,
        quad, cropManual, memberName, faceMember, poseGuess, poseGuessed, groups, topMembers, scanConflict, ocrText, uploadedId, driveUploaded,
      }) => ({
        id, sourceId, file, cleanBlob, status, selected, catalogId, qty, chosenPose, pendingKind, cropApplied, cropSkipped,
        quad, cropManual, memberName, faceMember, poseGuess, poseGuessed, groups, topMembers, scanConflict, ocrText, uploadedId, driveUploaded,
      })),
    };
    const hasContent = manualMode
      ? Boolean(draft.cart.length || draft.kindName || draft.q)
      : draft.items.length > 0;
    return { draft, hasContent };
  }
  function draftSignatureOf(draft) {
    return JSON.stringify({ ...draft, saved: 0 }, (key, value) => {
      if (value instanceof Blob) return { $blob: value.size, type: value.type, name: value.name || '', lastModified: value.lastModified || 0 };
      return value;
    });
  }
  async function persistAddDraft() {
    if (completed || signal.aborted) return;
    const { draft, hasContent } = buildAddDraft();
    if (!hasContent) {
      draftNote().textContent = '下書きに保存する内容がありません。';
      return;
    }
    try {
      await idbSet(draftKey(), draft);
      knownAddDraft = draft;
      draftSig = draftSignatureOf(draft);
      draftLive = true;
      addDraftActive = true;
      draftNote().textContent = 'この端末に下書きを保存しました。';
      showAddDraftActions();
      refreshDraftDot();
    } catch (err) {
      draftNote().textContent = '端末に下書きを保存できませんでした。';
      if (!addDraftActive) return;
      addDraftActive = false;
    }
  }
  /** 作業の変化を検知して下書きを自動保存する。署名が変わったときだけ書く。 */
  async function autosaveAddDraft() {
    if (completed || !state.user || !active()) return;
    if (!$('#personal-pane').classList.contains('hidden') || !$('#attach-pane').classList.contains('hidden')) return;
    const { draft, hasContent } = buildAddDraft();
    if (!hasContent) {
      // 作業を空にしたときは下書きも消す。未再開の下書きがある間は触らない。
      if (draftLive && knownAddDraft) {
        await idbDelete(draftKey()).catch(() => {});
        knownAddDraft = null;
        draftSig = undefined;
        addDraftActive = false;
        draftNote().textContent = '';
        showAddDraftActions();
        refreshDraftDot();
      }
      return;
    }
    // 未再開の下書き（「下書きに保存して外す」で残したもの等）は、新しい作業で上書きしない。
    // 再開するか削除すると draftLive が戻り、自動保存も再開する。
    if (!draftLive && knownAddDraft) return;
    const sig = draftSignatureOf(draft);
    if (sig === draftSig) return;
    try {
      await idbSet(draftKey(), draft);
      knownAddDraft = draft;
      draftSig = sig;
      draftLive = true;
      addDraftActive = true;
      const d = new Date(draft.saved);
      draftNote().textContent = `下書きを自動保存しました（${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}）`;
      showAddDraftActions();
      refreshDraftDot();
    } catch {}
  }
  function queueDraftSave() {
    clearTimeout(draftSaveTimer);
    if (completed || signal.aborted) return;
    draftSaveTimer = setTimeout(autosaveAddDraft, 800);
  }
  async function clearCompletedDraft(kind) {
    completed = true;
    clearTimeout(draftSaveTimer);
    await idbTx('readwrite', store => {
      const read = store.get(draftKey());
      read.onsuccess = () => {
        if (read.result?.kind === kind) store.delete(draftKey());
      };
    }).catch(() => toast('登録済みですが、下書きを削除できませんでした。', 'error'));
    knownAddDraft = null;
    draftSig = undefined;
    draftLive = true;
    addDraftActive = false;
    showAddDraftActions();
    refreshDraftDot();
  }
  $('#add-draft-save').addEventListener('click', async () => {
    if (!knownAddDraft && !await confirmDialog('入力内容と追加中の画像を、この端末に24時間保存しますか？', {
      okLabel: '下書きを保存', danger: false,
    })) return;
    await persistAddDraft();
  });
  async function deleteAddDraft() {
    if (!await confirmDialog('この端末の下書きを削除しますか？', { okLabel: '下書きを削除' })) return;
    try {
      await idbDelete(draftKey());
      knownAddDraft = null;
      draftSig = undefined;
      draftLive = true;
      addDraftActive = false;
      showAddDraftActions();
      draftNote().textContent = '下書きを削除しました。';
      refreshDraftDot();
    } catch (err) { draftNote().textContent = friendlyError(err); }
  }
  $('#add-draft-delete').addEventListener('click', deleteAddDraft);
  $('#add-resume-delete').addEventListener('click', deleteAddDraft);
  async function resumeAddDraft() {
    const draft = await getAddDraft();
    if (!draft) {
      knownAddDraft = null;
      showAddDraftActions();
      draftNote().textContent = '利用できる下書きがありません。';
      return;
    }
    if (processingQueue) { toast('画像の処理が完了してから再開してください。'); return; }
    if (draft.kind === 'photos' && draft.items.some(item => item.saveImage === false) &&
        !await confirmDialog('以前の下書きに画像を保存しない設定の写真があります。現在は登録時に画像もGoogle Driveに保存します。再開しますか？', {
          okLabel: '再開する', danger: false,
        })) return;
    if ((batch.length || manual.cart.size || manual.poses.size || manual.openMembers.size) && !await confirmDialog(
      '現在の入力を、この端末に保存した下書きで置き換えますか？', { okLabel: '再開する', danger: false }
    )) return;
    for (const item of batch) {
      URL.revokeObjectURL(item.preview);
      if (item.displayPreview) URL.revokeObjectURL(item.displayPreview);
    }
    resetBatch();
    manual.request++;
    manual.stage = 'kinds';
    manual.kind = '';
    manual.selected = [];
    manual.groups = null;
    manual.error = null;
    manual.retry = null;
    manual.openMembers.clear();
    manual.poses.clear();
    manual.cart.clear();
    resetManualImages();
    $('#m-q').value = '';
    renderManualSelection();
    renderManualCart();
    collectionOperations.clear();
    for (const [payload, id] of draft.operations || []) collectionOperations.set(payload, id);
    if (draft.kind === 'manual') {
      manual.cart = new Map(draft.cart);
      manual.poses = new Map(draft.poses);
      manual.images = new Map(draft.images || []);
      // 切り抜きの途中で閉じた画像は、開き直したときに切り抜き直す
      for (const [imageId, image] of manual.images) {
        if (image.crop === 'working') startManualCrop(imageId, image, renderManualSelection);
      }
      manual.selected = draft.selectedGroups || (draft.selected ? [draft.selected] : []);
      manual.groups = draft.groups ?? null;
      manual.kind = draft.kindName || manual.selected[0]?.kind_name || '';
      manual.stage = draft.stage || (manual.selected.length ? 'poses' : 'kinds');
      manual.openMembers = new Set(draft.openMembers || draft.memberIds || manual.selected.map(group => group.member_id));
      $('#m-q').value = draft.q || '';
      setMode(true);
      if (manual.groups?.length && manual.stage !== 'kinds') showManualPoses();
      else renderManualSelection();
      renderManualCart();
      if (manual.stage === 'kinds' && !manual.kinds) loadManualKinds();
      if (manual.stage === 'members' && !manual.groups) openManualMembers(manual.kind);
    } else {
      setMode(false);
      $('#opt-autocrop').checked = draft.autoCrop;
      const previews = new Map();
      for (const entry of draft.items) {
        const sourceId = entry.sourceId || entry.id;
        if (!previews.has(sourceId)) previews.set(sourceId, URL.createObjectURL(entry.file));
        const preview = previews.get(sourceId);
        const displayPreview = entry.cleanBlob ? URL.createObjectURL(entry.cleanBlob) : null;
        const needsProcessing = ['queued', 'processing'].includes(entry.status);
        const status = needsProcessing ? (photosOffline ? 'manual' : 'queued') : entry.status;
        const item = { ...entry, sourceId, preview, displayPreview, status };
        batch.push(item);
        renderBatchItem(item);
        if (displayPreview) $('#batch-' + item.id + ' img').src = displayPreview;
        setItemStatus(item, status === 'queued' ? 'ocr' : status === 'decided' ? 'decided' : 'confirm', '');
      }
      /* 復元したカードからソースを再構築する。枠は前回までに提示済みのため
         確認済みとして扱い、未判定のカードだけ背景パイプラインで判定し直す */
      for (const item of batch) {
        if (sources.some(entry => entry.id === item.sourceId)) continue;
        sources.push({
          id: item.sourceId, file: item.file, preview: item.preview,
          state: 'queued', restored: true, checked: true, detected: false,
          scannerFailed: false, origDims: null,
        });
      }
      if (draft.confirm) {
        $('#add-step-select').classList.add('hidden');
        $('#add-step-confirm').classList.remove('hidden');
        renderConfirm();
      }
      if (!photosOffline) {
        await processQueue();
        if (!$('#add-step-confirm').classList.contains('hidden')) renderConfirm();
      }
    }
    knownAddDraft = draft;
    addDraftActive = true;
    draftLive = true;
    draftSig = undefined;
    showAddDraftActions();
    draftNote().textContent = '下書きを再開しました。';
    queueDraftSave();
  }
  $('#add-draft-resume').addEventListener('click', resumeAddDraft);
  $('#add-resume-button').addEventListener('click', resumeAddDraft);

  // カタログにない写真の下書き: 登録の途中で戻っても、追加方法の画面から続ける・削除できるようにする
  const personalDraftId = () => 'add-personal-draft:' + state.user?.id;
  async function showPersonalDraftNote() {
    let saved = null;
    try { if (state.user) saved = await idbGet(personalDraftId()); } catch {}
    if (!active()) return;
    const fresh = saved && saved.saved > Date.now() - offlineLifetime;
    $('#add-personal-draft')?.classList.toggle('hidden', !fresh);
  }
  $('#add-personal-draft-delete')?.addEventListener('click', async () => {
    if (!await confirmDialog('カタログにない写真の下書きを削除しますか？', { okLabel: '下書きを削除' })) return;
    try { await idbDelete(personalDraftId()); } catch {}
    showPersonalDraftNote();
    refreshDraftDot();
  });
  showPersonalDraftNote();

  // 下書きの自動保存: 操作時のキューに加え、定期チェックと離脱時の保存で漏れを防ぐ。
  const draftWatcher = setInterval(() => { if (active()) autosaveAddDraft(); }, 3000);
  signal.addEventListener('abort', () => clearInterval(draftWatcher), { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') autosaveAddDraft();
  }, { signal });
  window.addEventListener('pagehide', () => autosaveAddDraft(), { signal });

  async function initAdd() {
    resetBatch();
    if (fromMember || fromKind) {
      const back = $('#add-collection-back');
      back.href = returnHref;
      back.querySelector('span').textContent = (fromMember || fromKind) + ' に戻る';
      back.classList.remove('hidden');
      $('#attach-back').classList.add('hidden');
    }
    const member = params.get('member');
    const kind = params.get('kind');
    for (const selector of ['#add-personal-link', '#m-personal']) {
      $(selector).href = personalHref(member || fromMember, kind || fromKind, params.get('pose'));
    }
    if (params.get('mode') === 'personal') {
      openPersonalForm();
      return;
    }
    knownAddDraft = await getAddDraft();
    draftLive = !knownAddDraft;
    draftSig = knownAddDraft ? draftSignatureOf(knownAddDraft) : undefined;
    showAddDraftActions();
    renderManualSelection();
    const attach = params.get('attach');
    if (attach) {
      $('#add-draft-tools').classList.add('hidden');
      $('#add-resume-banner').classList.add('hidden');
      draftLive = true;
      openAttach(attach);
      return;
    }
    const q = params.get('q') || '';
    if (q || kind || params.get('mode') === 'manual') {
      if (!active()) return;
      $('#m-q').value = q;
      if (kind) {
        setMode(true);
        openManualMembers(kind, member ? { member, pose: params.get('pose') } : null);
      } else openManual();
    }
  }
  function openPersonalForm() {
    $('#add-draft-tools').classList.add('hidden');
    $('#add-step-select').classList.add('hidden');
    $('#personal-pane').classList.remove('hidden');
    const form = $('#personal-form');
    bindEnterKey(form);
    const error = $('#personal-error');
    const save = $('#personal-save');
    const image = $('#personal-image');
    let pending;
    let preview;
    const imagePreview = $('#personal-preview');
    const releasePreview = () => { if (preview) URL.revokeObjectURL(preview); };
    // カタログにない写真のフォームも下書きを自動保存する（画像は端末内 IndexedDB）。
    const personalDraftKey = 'add-personal-draft:' + state.user.id;
    let personalRestoredFile = null;
    let personalDraftTimer = 0;
    const savePersonalDraft = async () => {
      if (completed || signal.aborted) return;
      const file = image.files[0] || personalRestoredFile || null;
      const data = {
        saved: Date.now(),
        member_name: form.elements.member_name.value,
        kind_name: form.elements.kind_name.value,
        pose: form.elements.pose.value,
        quantity: form.elements.quantity.value,
        file,
      };
      try {
        if (!data.member_name && !data.kind_name && !data.pose && !file) {
          await idbDelete(personalDraftKey);
        } else {
          await idbSet(personalDraftKey, data);
        }
      } catch {}
      refreshDraftDot();
    };
    const queuePersonalDraft = () => {
      clearTimeout(personalDraftTimer);
      personalDraftTimer = setTimeout(savePersonalDraft, 800);
    };
    form.addEventListener('input', queuePersonalDraft);
    form.addEventListener('change', queuePersonalDraft);
    image.addEventListener('change', () => {
      pending = null;
      personalRestoredFile = null;
      releasePreview();
      preview = image.files[0] ? URL.createObjectURL(image.files[0]) : null;
      imagePreview.classList.toggle('hidden', !preview);
      if (preview) imagePreview.src = preview;
      else imagePreview.removeAttribute('src');
    });
    signal.addEventListener('abort', releasePreview, { once: true });
    $('#personal-back').href = addHref();
    for (const key of ['member_name', 'kind_name', 'pose']) form.elements[key].value = params.get(key) || '';
    form.elements.member_name.value ||= fromMember;
    form.elements.kind_name.value ||= fromKind;
    const pose = form.elements.pose;
    const poseButtons = $$('#personal-poses button');
    const updatePoseButtons = () => poseButtons.forEach(button =>
      button.setAttribute('aria-pressed', String(button.textContent === pose.value.trim())));
    for (const button of poseButtons) {
      button.addEventListener('click', () => { pose.value = button.textContent; updatePoseButtons(); queuePersonalDraft(); });
    }
    pose.addEventListener('input', updatePoseButtons);
    updatePoseButtons();
    // 保存済みの下書きがあれば、URL パラメータの初期値より優先して復元する。
    (async () => {
      try {
        const savedPersonal = await idbGet(personalDraftKey);
        if (!savedPersonal) return;
        if (savedPersonal.saved <= Date.now() - offlineLifetime) {
          await idbDelete(personalDraftKey).catch(() => {});
          refreshDraftDot();
          return;
        }
        if (!active()) return;
        if (savedPersonal.member_name) form.elements.member_name.value = savedPersonal.member_name;
        if (savedPersonal.kind_name) form.elements.kind_name.value = savedPersonal.kind_name;
        if (savedPersonal.pose) form.elements.pose.value = savedPersonal.pose;
        if (savedPersonal.quantity) form.elements.quantity.value = savedPersonal.quantity;
        if (savedPersonal.file) {
          personalRestoredFile = savedPersonal.file;
          syncFilePicker(image, personalRestoredFile);
          releasePreview();
          preview = URL.createObjectURL(savedPersonal.file);
          imagePreview.classList.remove('hidden');
          imagePreview.src = preview;
        }
        updatePoseButtons();
        $('#personal-draft-status').textContent = '下書きを復元しました。';
      } catch {}
    })();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      if (photosOffline) { error.textContent = '登録には通信が必要です。'; return; }
      save.disabled = image.disabled = true;
      const inputs = new FormData(form);
      const payload = Object.fromEntries(['member_name', 'kind_name', 'pose'].map(key => [key, inputs.get(key).trim()]));
      payload.quantity = Number(inputs.get('quantity'));
      error.textContent = '';
      setSavingState('saving', '登録しています…');
      try {
        const file = image.files[0] || personalRestoredFile;
        const labels = [payload.member_name, payload.kind_name, payload.pose];
        const choices = file && await choosePhotoImages(await holdingsWithImages(), [{
          id: 0, key: photoPoseKey(...labels), label: labels.join(' ・ '), blob: file,
        }], signal);
        if (!active() || (file && !choices)) return;
        const wanted = Boolean(file && choices.has(0));
        const photo = wanted ? await storageBlobFromFile(file).catch(() => null) : null;
        if (!active()) return;
        // The quantity goes to the server first. The image follows and can fail alone.
        const quantity = { action: 'add_personal', ...payload };
        if (photo) quantity.image_pending = true;
        const signature = JSON.stringify(quantity);
        if (signature !== pending?.signature) pending = { signature, id: uuid() };
        setSavingState('saving', '所持枚数を登録しています…');
        await post('api/holdings.php', { ...quantity, operation_id: pending.id });
        if (storageGet('pv_home_view') === 'matrix') storageSet('pv_home_matrix_member', payload.member_name);
        completed = true;
        clearTimeout(personalDraftTimer);
        await idbDelete(personalDraftKey).catch(() => {});
        refreshDraftDot();
        const entries = photo ? [{ index: 0, name: labels.join('_'), blob: photo }] : [];
        const images = await saveImagesAfter({ action: 'add_personal', operation_id: pending.id, ...payload, ...(wanted ? choices.get(0) : {}) }, entries, null);
        if (wanted && !photo) toast('所持枚数は登録しました。画像は読み込めませんでした。', 'error');
        else if (images !== 'failed') toast(images === 'queued' ? '所持枚数を登録しました。画像はこのあと保存します。' : 'コレクションに登録しました', 'success');
        finished(images === 'queued' ? 'settings?uploads=1' : undefined);
      } catch (err) {
        if (err.message === 'drive_required') setPhotoDriveConnected(false);
        error.textContent = friendlyError(err);
      } finally {
        $('#saving').classList.add('hidden');
        save.disabled = image.disabled = false;
      }
    });
  }

  /* ============ 切り取り編集（四隅ドラッグ） ============ */
  const cropEd = { item: null, original: null, quad: null, pending: [], drag: null, draw: false, zoom: { scale: 1, x: 0, y: 0 } };
  const CROP_KEYS = ['tl', 'tr', 'br', 'bl'];
  const cornerLabels = ['左上', '右上', '右下', '左下'];
  const CROP_EDGE_PAIRS = { top: ['tl', 'tr'], right: ['tr', 'br'], bottom: ['br', 'bl'], left: ['bl', 'tl'] };
  const cropEdgeLabels = [['top', '上辺'], ['right', '右辺'], ['bottom', '下辺'], ['left', '左辺']];
  let manualCropping = false;

  function defaultQuad(width, height, smaller = false) {
    const margin = smaller ? .25 : .07;
    const x = width * margin, y = height * margin;
    return { tl: { x, y }, tr: { x: width - x, y }, br: { x: width - x, y: height - y }, bl: { x, y: height - y } };
  }

  async function openCropEditor(item, adding = false) {
    if (item.status === 'processing' || manualCropping || cropEd.item) return;
    const opener = document.activeElement;
    let original;
    try { original = makeMasterCanvas(await loadImg(item.preview), 2000); }
    catch { toast('この画像では切り取りを調整できません。', 'error'); return; }
    if (!active() || (!item.manualId && !batch.includes(item)) || cropEd.item) return;
    const { width, height } = original;
    const replace = !adding || !item.cropApplied;
    Object.assign(cropEd, {
      item, original, opener, replace, pending: [], changed: false, editing: null, nextCrop: null, pixels: null, suppressClick: false,
      // 枠がまだ無いカードや新しく足す枠では、なぞって描ける状態から始める
      draw: !item.quad || (adding && item.cropApplied), zoom: { scale: 1, x: 0, y: 0 },
      quad: replace && item.quad ? structuredClone(item.quad) : defaultQuad(width, height, adding),
    });
    $('#crop-img').src = original.toDataURL('image/jpeg', .85);
    const svg = $('#crop-svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const radius = Math.max(width, height) * .024;
    const hit = Math.max(width, height) * .075;
    svg.innerHTML = '<g id="crop-other-regions" aria-hidden="true"></g>' +
      '<polygon id="crop-poly" class="crop-poly" vector-effect="non-scaling-stroke"></polygon>' +
      cropEdgeLabels.map(([edge, label]) => `<g class="crop-edge" data-edge="${edge}" tabindex="0" aria-label="${label}を調整">
        <circle class="crop-hit" r="${hit * .8}"></circle><circle class="crop-edge-vis" r="${radius * .72}"></circle></g>`).join('') +
      cornerLabels.map(label => `<g class="crop-dot" tabindex="0" aria-label="${label}の角を調整">
        <circle class="crop-hit" r="${hit}"></circle><circle class="crop-vis" r="${radius}"></circle></g>`).join('');
    svg.querySelector('#crop-poly').addEventListener('pointerdown', event => startCropDrag(event));
    svg.querySelectorAll('.crop-dot').forEach((dot, index) => {
      const key = CROP_KEYS[index];
      dot.addEventListener('pointerdown', event => startCropDrag(event, key));
      dot.addEventListener('keydown', event => {
        const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        const move = moves[event.key];
        if (!move) return;
        event.preventDefault();
        const step = Math.max(width, height) * (event.shiftKey ? .025 : .005);
        const point = cropEd.quad[key];
        moveCropPoint(key, point.x + move[0] * step, point.y + move[1] * step);
      });
    });
    svg.querySelectorAll('.crop-edge').forEach(handle => {
      const edge = handle.dataset.edge;
      handle.addEventListener('pointerdown', event => startCropDrag(event, 'edge:' + edge));
      handle.addEventListener('keydown', event => {
        const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        const move = moves[event.key];
        if (!move) return;
        event.preventDefault();
        const step = Math.max(width, height) * (event.shiftKey ? .025 : .005);
        moveCropEdge(edge, cropEd.quad, move[0] * step, move[1] * step);
      });
    });
    const editor = $('#crop-editor');
    // カタログの画像は1ポーズに1枚なので、「切り取って次へ」と切り取り済みの列は出さない
    editor.classList.toggle('crop-single', Boolean(item.manualId));
    editor.classList.remove('hidden');
    editor.showModal();
    document.body.style.overflow = 'hidden';
    applyCropZoom();
    syncCropRegions();
    renderCropStrip();
    syncCropOverlay();
    setCropDraw(cropEd.draw);
    $('#crop-cancel').focus({ preventScroll: true });
  }

  function cropPointer(event) {
    const rect = $('#crop-svg').getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width * cropEd.original.width,
      y: (event.clientY - rect.top) / rect.height * cropEd.original.height,
    };
  }
  function clampCropPoint(point) {
    const { width, height } = cropEd.original;
    return { x: Math.max(0, Math.min(width, point.x)), y: Math.max(0, Math.min(height, point.y)) };
  }
  function drawCropRect(a, b) {
    const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y);
    cropEd.quad = { tl: { x: left, y: top }, tr: { x: right, y: top }, br: { x: right, y: bottom }, bl: { x: left, y: bottom } };
    cropEd.changed = true;
    syncCropOverlay();
  }
  function moveCropEdge(edge, fromQuad, dx, dy) {
    const { width, height } = cropEd.original;
    const [aKey, bKey] = CROP_EDGE_PAIRS[edge];
    const a = fromQuad[aKey], b = fromQuad[bKey];
    const shiftX = Math.max(-Math.min(a.x, b.x), Math.min(width - Math.max(a.x, b.x), dx));
    const shiftY = Math.max(-Math.min(a.y, b.y), Math.min(height - Math.max(a.y, b.y), dy));
    cropEd.quad[aKey] = { x: a.x + shiftX, y: a.y + shiftY };
    cropEd.quad[bKey] = { x: b.x + shiftX, y: b.y + shiftY };
    cropEd.changed = true;
    syncCropOverlay();
  }
  function startCropDrag(event, key, fromBg = false) {
    if (!event.isPrimary || event.button !== 0) return;
    if (!key && cropEd.draw) {
      cropEd.drag = { draw: true, key: null, id: event.pointerId, start: clampCropPoint(cropPointer(event)),
        startQuad: structuredClone(cropEd.quad), prevChanged: cropEd.changed, fromBg };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (key) setCropDraw(false);
    cropEd.drag = { key, id: event.pointerId, start: cropPointer(event), quad: structuredClone(cropEd.quad), fromBg };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }
  function moveCropPoint(key, x, y) {
    const { width, height } = cropEd.original;
    cropEd.quad[key] = { x: Math.max(0, Math.min(width, x)), y: Math.max(0, Math.min(height, y)) };
    cropEd.changed = true;
    syncCropOverlay();
  }
  function onCropPointerMove(event) {
    const drag = cropEd.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const point = cropPointer(event);
    const dx = point.x - drag.start.x, dy = point.y - drag.start.y;
    if (drag.draw) { drawCropRect(drag.start, clampCropPoint(point)); return; }
    if (drag.pan) {
      cropEd.zoom.x = drag.zoomX + (event.clientX - drag.clientX);
      cropEd.zoom.y = drag.zoomY + (event.clientY - drag.clientY);
      clampCropZoom();
      applyCropZoom();
      return;
    }
    if (typeof drag.key === 'string' && drag.key.startsWith('edge:')) {
      moveCropEdge(drag.key.slice(5), drag.quad, dx, dy);
      return;
    }
    if (drag.key) {
      const start = drag.quad[drag.key];
      moveCropPoint(drag.key, start.x + dx, start.y + dy);
      return;
    }
    translateCrop(drag.quad, dx, dy);
  }
  $('#crop-svg').addEventListener('pointermove', onCropPointerMove);
  /* iOS Safari は touch-action を解釈しない世代があり、隅のドラッグを
     スクロールと誤認して pointercancel で打ち切ることがある。
     ドラッグ中だけタッチ移動の既定動作を止めて、指の動きを隅に専念させる */
  $('#crop-svg').addEventListener('touchmove', event => { if (cropEd.drag) event.preventDefault(); }, { passive: false });
  /* 枠が画像の端いっぱいのとき、隅の中心は SVG の境界上に来る。WebKit では
     その一点がドットではなく SVG 背景として判定され、掴めないことがある
     （実測: elementFromPoint が中心で svg を返し、6px 内側では circle を返した）。
     背景に落ちた pointerdown は、近くに隅があればその隅のドラッグとして拾う */
  function startNearestCropDrag(event) {
    if (!cropEd.quad || cropEd.drag) return;
    if (cropEd.draw) { startCropDrag(event, null, true); return; }
    const point = cropPointer(event);
    const reach = Math.max(cropEd.original.width, cropEd.original.height) * .07;
    let best = null, bestDist = reach;
    for (const key of CROP_KEYS) {
      const d = Math.hypot(cropEd.quad[key].x - point.x, cropEd.quad[key].y - point.y);
      if (d < bestDist) { bestDist = d; best = key; }
    }
    if (best) { startCropDrag(event, best, true); return; }
    if (cropEd.zoom?.scale > 1) {
      cropEd.drag = { pan: true, key: null, id: event.pointerId, clientX: event.clientX, clientY: event.clientY,
        zoomX: cropEd.zoom.x, zoomY: cropEd.zoom.y, fromBg: true };
      event.preventDefault();
    }
  }
  $('#crop-svg').addEventListener('pointerdown', event => {
    if (event.target !== event.currentTarget) return;
    startNearestCropDrag(event);
  });
  /* 端の隅はドットの外半分がフレームの外に出る。ブラウザによってはその帯の
     押下が SVG に届かないため、フレームの外側（ステージ）で受けた押下も拾う。
     座標は SVG の矩形から外挿するので、枠の外でも隅の近くなら掴める */
  const cropStage = $('.crop-stage');
  cropStage.addEventListener('pointerdown', event => {
    if (event.target.closest('.crop-dot') || event.target.closest('#crop-poly')) return;
    startNearestCropDrag(event);
  });
  cropStage.addEventListener('pointermove', onCropPointerMove);
  /* 端の隅では、ドット中心への押下が WebKit でエディタ本体（余白）に落ちて
     何も起きないことがある（実測: 中心の押下は dialog 宛て、2px 内側は circle 宛て）。
     エディタ全体でも近くの隅を拾い、操作部品の上だけは対象外にする */
  const cropEditorEl = $('#crop-editor');
  cropEditorEl.addEventListener('pointerdown', event => {
    if (event.target.closest('button, a, input, select, textarea, .crop-strip')) return;
    if (event.target.closest('.crop-dot') || event.target.closest('#crop-poly')) return;
    startNearestCropDrag(event);
  });
  cropEditorEl.addEventListener('pointermove', onCropPointerMove);
  function translateCrop(quad, dx, dy) {
    const points = Object.values(quad);
    const xs = points.map(point => point.x), ys = points.map(point => point.y);
    const shiftX = Math.max(-Math.min(...xs), Math.min(cropEd.original.width - Math.max(...xs), dx));
    const shiftY = Math.max(-Math.min(...ys), Math.min(cropEd.original.height - Math.max(...ys), dy));
    cropEd.quad = Object.fromEntries(CROP_KEYS.map(key => [key, { x: quad[key].x + shiftX, y: quad[key].y + shiftY }]));
    cropEd.changed = true;
    syncCropOverlay();
  }
  $('#crop-svg').addEventListener('click', event => {
    /* 背景から始めた隅ドラッグの直後の click で、枠がタップ位置へ飛ばないようにする */
    if (cropEd.suppressClick) { cropEd.suppressClick = false; return; }
    if (event.target !== event.currentTarget) return;
    const point = cropPointer(event);
    const center = Object.values(cropEd.quad).reduce((sum, corner) =>
      ({ x: sum.x + corner.x / 4, y: sum.y + corner.y / 4 }), { x: 0, y: 0 });
    translateCrop(cropEd.quad, point.x - center.x, point.y - center.y);
  });
  function onCropDragEnd(event) {
    const drag = cropEd.drag;
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.draw) {
      const quad = cropEd.quad;
      const minimum = Math.max(cropEd.original.width, cropEd.original.height) * .02;
      if (quad.tr.x - quad.tl.x < minimum || quad.bl.y - quad.tl.y < minimum) {
        cropEd.quad = drag.startQuad;
        cropEd.changed = drag.prevChanged;
        syncCropOverlay('枠が小さすぎます。写真の周りをなぞってください。');
      } else {
        setCropDraw(false);
        syncCropOverlay('枠を描きました。四隅や辺の●で微調整できます。拡大ボタンで大きく見えます。');
      }
      cropEd.suppressClick = true;
      cropEd.drag = null;
      return;
    }
    if (drag.fromBg && event.clientX !== undefined) {
      const point = cropPointer(event);
      if (Math.hypot(point.x - drag.start.x, point.y - drag.start.y) > 4) cropEd.suppressClick = true;
    }
    cropEd.drag = null;
  }
  for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    $('#crop-svg').addEventListener(eventName, onCropDragEnd);
    cropStage.addEventListener(eventName, onCropDragEnd);
    cropEditorEl.addEventListener(eventName, onCropDragEnd);
  }

  function cropPoints(quad) { return CROP_KEYS.map(key => `${quad[key].x},${quad[key].y}`).join(' '); }
  function otherCrops() {
    const sourceId = cropEd.item.sourceId;
    return [
      ...batch.filter(item => item.sourceId === sourceId && item.cropApplied && item.quad
        && !(item === cropEd.item && (cropEd.replace || cropEd.pending.some(cut => cut.replace)))).map(item => item.quad),
      ...cropEd.pending.filter(cut => cut !== cropEd.editing).map(cut => cut.quad),
    ];
  }
  function syncCropOverlay(message) {
    if (!cropEd.quad) return;
    $('#crop-title').textContent = cropEd.editing ? '枠を調整' : cropEd.replace ? '切り取り' : '別の写真';
    $('#crop-poly').setAttribute('points', cropPoints(cropEd.quad));
    $$('#crop-svg .crop-dot').forEach((dot, index) => {
      const point = cropEd.quad[CROP_KEYS[index]];
      dot.querySelectorAll('circle').forEach(circle => {
        circle.setAttribute('cx', point.x);
        circle.setAttribute('cy', point.y);
      });
    });
    $$('#crop-svg .crop-edge').forEach(handle => {
      const [aKey, bKey] = CROP_EDGE_PAIRS[handle.dataset.edge];
      const a = cropEd.quad[aKey], b = cropEd.quad[bKey];
      handle.querySelectorAll('circle').forEach(circle => {
        circle.setAttribute('cx', (a.x + b.x) / 2);
        circle.setAttribute('cy', (a.y + b.y) / 2);
      });
    });
    const kept = cropEd.pending.length;
    const countToApply = kept + Number(!cropEd.editing && includeCurrentCrop());
    $('#crop-apply span').textContent = countToApply && !cropEd.item?.manualId ? `完了（${countToApply}枚）` : '完了';
    $('#crop-next span').textContent = cropEd.editing ? '変更を反映' : '切り取って次へ';
    $('#crop-remove').classList.toggle('hidden', !cropEd.editing);
    const count = kept ? `切り取り済み ${kept}枚。 ` : '';
    const status = $('#crop-status');
    const text = message || count + (kept && !cropEd.changed
      ? '次の写真の枠を描くか、完了を押します。' : '四隅や辺の●をドラッグするか、「枠を描く」でなぞってください。');
    if (status.textContent !== text) status.textContent = text;
  }
  function setCropDraw(on) {
    cropEd.draw = Boolean(on);
    $('#crop-editor').classList.toggle('crop-draw', cropEd.draw);
    $('#crop-draw').setAttribute('aria-pressed', String(cropEd.draw));
    if (cropEd.draw) syncCropOverlay('写真1枚の周りを、指でなぞって枠を描いてください。');
  }
  $('#crop-draw').addEventListener('click', () => setCropDraw(!cropEd.draw));
  function applyCropZoom() {
    const zoom = cropEd.zoom || (cropEd.zoom = { scale: 1, x: 0, y: 0 });
    $('.crop-frame').style.transform = zoom.scale === 1 && !zoom.x && !zoom.y
      ? '' : `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`;
    $('#crop-zoom-in').disabled = zoom.scale >= 4;
    $('#crop-zoom-out').disabled = zoom.scale <= 1;
  }
  function clampCropZoom() {
    const zoom = cropEd.zoom;
    if (!zoom) return;
    const stage = $('.crop-stage'), frame = $('.crop-frame');
    const maxX = Math.max(0, (frame.offsetWidth * zoom.scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (frame.offsetHeight * zoom.scale - stage.clientHeight) / 2);
    zoom.x = Math.max(-maxX, Math.min(maxX, zoom.x));
    zoom.y = Math.max(-maxY, Math.min(maxY, zoom.y));
  }
  function stepCropZoom(factor) {
    const zoom = cropEd.zoom || (cropEd.zoom = { scale: 1, x: 0, y: 0 });
    zoom.scale = Math.max(1, Math.min(4, zoom.scale * factor));
    if (zoom.scale === 1) { zoom.x = 0; zoom.y = 0; }
    clampCropZoom();
    applyCropZoom();
  }
  $('#crop-zoom-in').addEventListener('click', () => stepCropZoom(1.5));
  $('#crop-zoom-out').addEventListener('click', () => stepCropZoom(1 / 1.5));
  function includeCurrentCrop() {
    return cropEd.changed || (!cropEd.pending.length && cropEd.replace);
  }
  function renderCropStrip(scrollToEnd = false) {
    const strip = $('#crop-strip');
    strip.classList.toggle('hidden', !cropEd.pending.length);
    strip.replaceChildren(...cropEd.pending.map((cut, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'crop-strip-photo';
      button.setAttribute('aria-label', `${index + 1}枚目の枠を調整`);
      button.setAttribute('aria-pressed', String(cropEd.editing === cut));
      const photo = new Image();
      photo.src = cut.thumbnail;
      photo.alt = '';
      const label = document.createElement('span');
      label.textContent = index + 1;
      button.append(photo, label);
      button.addEventListener('click', () => editStagedCrop(cut));
      return button;
    }));
    if (!cropEd.pending.length) return;
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'crop-strip-photo crop-strip-new';
    next.textContent = '＋';
    next.setAttribute('aria-label', '次の写真の切り取りに戻る');
    next.setAttribute('aria-pressed', String(!cropEd.editing));
    next.addEventListener('click', () => returnToNextCrop());
    strip.append(next);
    if (scrollToEnd) strip.scrollLeft = strip.scrollWidth;
  }
  function editStagedCrop(cut) {
    if (cropEd.editing === cut) return;
    if (cropEd.editing && cropEd.changed && !stageCrop()) return;
    if (!cropEd.editing) cropEd.nextCrop = { quad: cropEd.quad, changed: cropEd.changed };
    Object.assign(cropEd, { editing: cut, quad: structuredClone(cut.quad), replace: cut.replace, changed: false });
    setCropDraw(false);
    syncCropRegions();
    renderCropStrip();
    syncCropOverlay();
    $('#crop-strip button[aria-pressed="true"]').focus({ preventScroll: true });
  }
  function returnToNextCrop() {
    if (!cropEd.editing) return;
    if (cropEd.changed && !stageCrop()) return;
    Object.assign(cropEd, { ...cropEd.nextCrop, editing: null, nextCrop: null, replace: !cropEd.pending.length && !cropEd.item.cropApplied });
    syncCropRegions();
    renderCropStrip();
    syncCropOverlay();
    $('#crop-next').focus({ preventScroll: true });
  }
  function syncCropRegions() {
    $('#crop-other-regions').replaceChildren(...otherCrops().map(quad => {
      const mark = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      mark.setAttribute('points', cropPoints(quad));
      mark.setAttribute('vector-effect', 'non-scaling-stroke');
      return mark;
    }));
  }
  function validCropRegion(quad) {
    const points = CROP_KEYS.map(key => quad[key]);
    const minimum = Math.max(cropEd.original.width, cropEd.original.height) * .018;
    return points.every((a, index) => {
      const b = points[(index + 1) % 4], c = points[(index + 2) % 4];
      return Math.hypot(b.x - a.x, b.y - a.y) >= minimum
        && (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) > minimum * minimum;
    });
  }
  function isSameCrop(a, b) {
    const tolerance = Math.max(cropEd.original.width, cropEd.original.height) * .025;
    return CROP_KEYS.every(key => Math.hypot(a[key].x - b[key].x, a[key].y - b[key].y) <= tolerance);
  }
  function stageCrop() {
    if (!validCropRegion(cropEd.quad)) {
      syncCropOverlay('枠が交差しないように、写真の四隅を合わせてください。');
      return false;
    }
    if (otherCrops().some(quad => isSameCrop(cropEd.quad, quad))) {
      syncCropOverlay('すでに切り取った範囲です。別の写真に枠を合わせてください。');
      return false;
    }
    const quad = structuredClone(cropEd.quad);
    try {
      cropEd.pixels ||= readCropPixels(cropEd.original);
      const thumbnail = warpManualCard(cropEd.pixels, quad, 96).toDataURL('image/jpeg', .8);
      if (cropEd.editing) Object.assign(cropEd.editing, { quad, thumbnail });
      else cropEd.pending.push({ quad, thumbnail, replace: cropEd.replace });
    } catch {
      syncCropOverlay('切り取りを確認できませんでした。枠を調整してください。');
      return false;
    }
    cropEd.changed = false;
    return true;
  }
  function closeCropEditor() {
    const editor = $('#crop-editor');
    editor.close();
    editor.classList.add('hidden');
    document.body.style.overflow = '';
    cropEd.opener?.focus({ preventScroll: true });
    // カタログの画像は編集用に一時 URL を作っているので、閉じたら片付ける（枠は適用時に読み出し済み）
    if (cropEd.item?.manualId) URL.revokeObjectURL(cropEd.item.preview);
    Object.assign(cropEd, { item: null, original: null, opener: null, quad: null, drag: null, pending: [], editing: null, nextCrop: null, pixels: null, draw: false, zoom: { scale: 1, x: 0, y: 0 } });
    setCropDraw(false);
    applyCropZoom();
    editor.classList.remove('crop-single');
    $('#crop-img').removeAttribute('src');
    $('#crop-other-regions')?.replaceChildren();
    $('#crop-strip').replaceChildren();
    $('#crop-strip').classList.add('hidden');
    setBtnLoading($('#crop-auto'), false);
    /* 切り取り位置の確認中にエディタを閉じたら、枠表示を最新の状態へ戻す */
    refreshFrames();
  }
  async function requestCloseCropEditor() {
    const staged = cropEd.pending.length;
    if (staged || cropEd.changed) {
      const message = staged
        ? `切り取り済みの${staged}枚を保存せずに閉じますか？`
        : '調整中の切り取り枠を保存せずに閉じますか？';
      if (!await confirmDialog(message, { okLabel: '保存せずに閉じる', danger: true })) return;
    }
    closeCropEditor();
  }
  $('#crop-cancel').addEventListener('click', requestCloseCropEditor);
  $('#crop-editor').addEventListener('cancel', event => { event.preventDefault(); requestCloseCropEditor(); });
  $('#crop-reset').addEventListener('click', () => {
    cropEd.quad = defaultQuad(cropEd.original.width, cropEd.original.height, !cropEd.replace);
    cropEd.changed = true;
    syncCropOverlay();
  });
  $('#crop-auto').addEventListener('click', async () => {
    const button = $('#crop-auto');
    const { original } = cropEd;
    setBtnLoading(button, true);
    try {
      const { quads, quad, scanner } = await detectQuadFull(original, { force: true });
      if (cropEd.original !== original) return;
      if (scanner === false) {
        syncCropOverlay('検出ライブラリを読み込めませんでした。通信環境を確認して、もう一度お試しください。');
        return;
      }
      const choices = quads?.length ? quads : quad ? [quad] : [];
      const available = choices.find(candidate => !otherCrops().some(existing => quadsOverlap(candidate, existing)));
      if (available) {
        cropEd.quad = available;
        cropEd.changed = true;
        syncCropOverlay();
      } else syncCropOverlay('未切り取りの写真を検出できませんでした。枠を手で合わせてください。');
    } finally { if (cropEd.original === original) setBtnLoading(button, false); }
  });
  $('#crop-next').addEventListener('click', () => {
    if (cropEd.editing) { returnToNextCrop(); return; }
    if (!stageCrop()) return;
    cropEd.replace = false;
    cropEd.changed = false;
    cropEd.quad = defaultQuad(cropEd.original.width, cropEd.original.height, true);
    syncCropRegions();
    renderCropStrip(true);
    syncCropOverlay();
    setCropDraw(true);
  });
  $('#crop-remove').addEventListener('click', () => {
    const removed = cropEd.editing;
    if (!removed) return;
    cropEd.pending = cropEd.pending.filter(cut => cut !== removed);
    if (removed.replace && !cropEd.item.cropApplied && cropEd.pending.length) cropEd.pending[0].replace = true;
    cropEd.changed = false;
    returnToNextCrop();
    syncCropOverlay('切り取りを外しました。');
  });
  $('#crop-apply').addEventListener('click', async () => {
    if (includeCurrentCrop() && !stageCrop()) return;
    if (!cropEd.pending.length) { closeCropEditor(); return; }
    const { item, pixels, pending } = cropEd;
    closeCropEditor();
    if (item.manualId) { await applyManualCrop(item, pixels, pending[pending.length - 1].quad); return; }
    manualCropping = true;
    showFullLoading('切り取った写真を読み取っています…');
    let lastAdded;
    let added = 0;
    let failures = 0;
    try {
      for (const cut of pending) {
        if (signal.aborted || !batch.includes(item)) break;
        let master;
        try { master = warpManualCard(pixels, cut.quad); }
        catch { failures++; continue; }
        const card = cut.replace ? item : spawnSibling(item, cut.quad, added);
        if (!cut.replace) { added++; lastAdded = card; }
        card.expanded = true;
        card.quad = cut.quad;
        card.looseQuad = null;
        card.cropApplied = card.cropManual = true;
        card.status = 'processing';
        setItemStatus(card, 'ocr', '読み取り中…');
        try { await applyMaster(card, master); }
        catch { card.status = 'manual'; setItemStatus(card, 'manual', '要確認'); }
      }
      if (addDraftActive && !signal.aborted) await persistAddDraft();
    } finally {
      manualCropping = false;
      if (active()) hideFullLoading();
      renderConfirm();
      refreshFrames();
    }
    if (!active()) return;
    $('#confirm-' + (lastAdded || item).id)?.scrollIntoView({ block: 'nearest' });
    if (failures) toast(`${failures}枚を切り取れませんでした。四隅を調整してください。`, 'error');
    else toast(added ? `${added}枚を追加しました` : '切り取りを適用しました');
  });

  async function applyManualCrop(item, pixels, quad) {
    const image = manual.images.get(item.manualId);
    if (!image) return;
    try {
      image.blob = await makeStorageBlob(warpManualCard(pixels, quad));
      image.quad = quad;
      image.crop = 'manual';
      // 一度保存した画像は、切り抜きを変えたら保存し直す
      image.driveUploaded = false;
    } catch {
      toast('切り取れませんでした。四隅を調整してください。', 'error');
      return;
    }
    removeManualPreview(item.manualId);
    item.onCropped?.();
    if (addDraftActive) queueDraftSave();
    toast('切り取りを適用しました');
  }
  /** 選んだ写真を外す前に、下書きに残すか・捨てるかを選んでもらう */
  async function cancelSelection() {
    const choice = await choiceDialog('選んだ写真を外しますか？', [
      { value: 'save', label: '下書きに保存して外す', primary: true },
      { value: 'discard', label: '保存せずに破棄', danger: true },
    ], { detail: '下書きはこの端末に保存され、追加画面からあとで再開できます。' });
    if (!choice || !active()) return;
    if (choice === 'save') {
      clearTimeout(draftSaveTimer);
      await persistAddDraft();
      if (!active()) return;
      if (!knownAddDraft || !addDraftActive) {
        toast('下書きを保存できなかったため、写真はそのまま残しています。', 'error');
        return;
      }
      // 保存した下書きを「未再開」に戻し、空になった作業の自動保存で消されないようにする
      draftLive = false;
    }
    releasePreviews();
    resetBatch();
    if (choice === 'save') {
      showAddDraftActions();
      toast('下書きに保存しました', 'success');
    } else {
      queueDraftSave();
    }
  }

  function updateAddActions() {
    $('#add-draft-save').classList.add('hidden');
    queueDraftSave();
    if (!$('#manual-pane').classList.contains('hidden')) {
      const quantity = [...queuedSelection().values()].reduce((sum, item) => sum + item.quantity, 0);
      view.setActions({
        label: quantity ? `登録する（${quantity}枚）` : '登録する',
        cancelLabel: manual.stage !== 'kinds' ? '種別の選択に戻る' : '追加方法へ戻る',
        cancel: () => {
          if (manualSaving) return;
          if (manual.stage !== 'kinds') openManualKinds();
          else setMode(false);
        },
        primary: registerManual, disabled: !quantity || manualSaving, save: true,
      });
      return;
    }
    if (!batch.length || !$('#attach-pane').classList.contains('hidden')) {
      view.setActions(null);
      return;
    }
    const pending = batch.filter(item => item.status === 'queued' || item.status === 'processing').length;
    skipConfidentFrames();
    if (!$('#add-step-confirm').classList.contains('hidden')) {
      const quantity = batch.reduce((sum, item) => sum + item.qty, 0);
      const guessed = batch.some(item => item.selected && item.catalogId && item.poseGuessed);
      view.setActions({
        label: guessed ? `このまま登録する（${quantity}枚）` : `登録する（${quantity}枚）`, cancelLabel: '画像の選択に戻る', cancel: backToSelection,
        primary: saveAll, disabled: pending > 0 || batchSaving || manualCropping || batch.some(item => !item.catalogId || !item.cleanBlob), save: true,
      });
    } else if (!$('#add-step-frames').classList.contains('hidden')) {
      const source = sources.find(entry => entry.id === framesSourceId);
      const isLast = Boolean(source) && sources.every(entry => entry === source || entry.checked);
      view.setActions({
        label: isLast ? '確認へ進む' : 'この写真で次へ',
        cancelLabel: '画像の選択に戻る', cancel: backFromFrames,
        primary: advanceFrames, disabled: !source || !source.detected,
      });
    } else if (sources.some(entry => !entry.checked)) {
      /* 未確認のソースが残っている間は、まず切り取り位置の確認へ進む。
         判定は裏で進んでいるので、ここでは待たせない */
      const unchecked = sources.filter(entry => !entry.checked);
      const ready = unchecked.some(entry => entry.detected || entry.state === 'done' || entry.state === 'error');
      view.setActions({
        label: ready ? `切り取り位置を確認（残り${unchecked.length}枚）` : '切り取りを検出しています…',
        cancelLabel: '画像の選択を取り消す', cancel: cancelSelection,
        primary: () => { const next = firstUncheckedSource(); if (next) showFrames(next); },
        disabled: !ready,
      });
    } else {
      view.setActions({
        label: pending ? `${batch.find(item => item.status === 'processing')?.statusText || '読み取り中…'}（${batch.length - pending}/${batch.length}）` : `確認へ進む（${batch.length}枚）`,
        cancelLabel: '画像の選択を取り消す', cancel: cancelSelection,
        primary: showConfirmation, disabled: pending > 0,
      });
    }
  }

  function finished(destination = returnHref) {
    completed = true;
    clearTimeout(draftSaveTimer);
    releasePreviews();
    resetBatch();
    manual.cart.clear();
    manual.poses.clear();
    resetManualImages();
    manual.selected = [];
    knownAddDraft = null;
    if (active()) view.navigate(destination, { discard: true });
    else view.dispose();
  }
  function releasePreviews() {
    for (const item of batch) {
      URL.revokeObjectURL(item.preview);
      if (item.displayPreview) URL.revokeObjectURL(item.displayPreview);
    }
  }
  view.resume = updateAddActions;
  view.leave = () => {
    if (bulk.open) bulk.close();
    if (sheet.item) closeKindPicker();
    if (cropEd.item) closeCropEditor();
    autosaveAddDraft();
  };
  signal.addEventListener('abort', () => {
    releasePreviews();
    resetManualImages();
    clearTimeout(_sheetDeb);
  }, { once: true });
  return initAdd();
}

function mountTextAdd(view, saveItems, returnHref) {
  const { $, signal, active, toast } = view;
  const dialog = $('#text-add-dialog');
  const source = $('#text-add-source');
  const file = $('#text-add-file');
  const results = $('#text-add-results');
  const status = $('#text-add-status');
  const ai = $('#text-add-ai');
  const match = $('#text-add-match');
  const save = $('#text-add-save');
  const reader = createPhotoTextReader(signal);
  mountPhotoCsvGuide(ai, false);
  let job = 0;
  let rows = [];
  let saving = false;
  function reset() {
    job++;
    rows = [];
    results.replaceChildren();
    $('.ai-photo-output')?.remove();
    update();
    status.textContent = '';
  }
  $('#add-from-text').addEventListener('click', () => dialog.showModal());
  $('#text-add-close').addEventListener('click', () => { if (!saving) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  source.addEventListener('input', () => { reset(); file.value = ''; });
  file.addEventListener('change', async () => {
    const selected = file.files[0];
    if (!selected) return;
    reset();
    const version = job;
    try {
      if (selected.size > 80000) throw new Error();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer());
      if (version !== job) return;
      if (text.length > source.maxLength || text.includes('\0')) throw new Error();
      source.value = text;
      status.textContent = '内容を確認して照合してください。';
    } catch {
      if (version !== job) return;
      file.value = '';
      status.textContent = 'UTF-8のテキスト・CSV・TSVを2万文字以内で選んでください。';
    }
  });
  function update() {
    const chosen = rows.filter(row => row.check.checked);
    save.disabled = saving || !chosen.length || chosen.some(row => !row.amount.validity.valid);
    save.textContent = save.disabled ? '選んだ写真を所持に追加'
      : '所持に追加（' + chosen.reduce((n, row) => n + row.amount.valueAsNumber, 0) + '枚）';
  }
  results.addEventListener('input', update);
  async function preview(useAI) {
    reset();
    const version = job;
    const text = source.value.trim();
    if (!text) { status.textContent = '文章を入力するかファイルを選んでください。'; return; }
    ai.disabled = match.disabled = true;
    try {
      status.textContent = useAI ? 'Buddies AIで整形しています…' : 'カタログと照合しています…';
      let formatted = text, fallback = '';
      if (useAI) {
        try { formatted = await formatPhotoText(text, 'give', signal); }
        catch (error) { fallback = error.message + ' 原文で照合しました。'; }
      }
      if (!active() || version !== job) return;
      if (useAI && !fallback) showFormattedText(ai, formatted);
      const data = await reader.matchImportPost(formatted, 'give');
      if (!active() || version !== job) return;
      const excluded = data.rows.filter(row => row.side === 'want').length;
      for (const row of data.rows) {
        if (row.side === 'want') continue;
        const photo = row.choices[0];
        const label = [photo.member_name, photo.kind_name, photo.pose].join(' ・ ');
        const line = document.createElement('div');
        line.className = 'text-add-row';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = true;
        check.id = 'text-add-check-' + rows.length;
        const name = document.createElement('label');
        name.textContent = label;
        name.htmlFor = check.id;
        const amount = document.createElement('input');
        Object.assign(amount, { type: 'number', required: true, min: 1, max: 1000000, value: row.quantity });
        amount.setAttribute('aria-label', label + 'の追加枚数');
        line.append(check, name, amount);
        results.append(line);
        rows.push({ check, amount, id: Number(row.selected) });
      }
      status.textContent = fallback + `候補${rows.length}件。写真と追加枚数を確認してください。` +
        (excluded ? `「求」${excluded}件は除外しました。` : '');
      if (data.issues.length) {
        const issues = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = `照合できなかった行（${data.issues.length}件）`;
        issues.append(title);
        for (const raw of data.issues) {
          const p = document.createElement('p');
          p.textContent = raw;
          issues.append(p);
        }
        results.append(issues);
      }
      update();
    } catch (err) {
      if (version === job) status.textContent = useAI ? err.message : friendlyError(err);
    } finally { ai.disabled = match.disabled = false; }
  }
  match.addEventListener('click', () => preview(false));
  ai.addEventListener('click', () => preview(true));
  save.addEventListener('click', async () => {
    if (save.disabled || saving) return;
    const items = rows.filter(row => row.check.checked).map(row => ({ catalog_id: row.id, quantity: row.amount.valueAsNumber }));
    saving = true;
    results.inert = true;
    save.disabled = file.disabled = source.disabled = ai.disabled = match.disabled = true;
    try {
      await saveItems(items);
      if (!active()) return;
      reset();
      source.value = file.value = '';
      dialog.close();
      toast('所持リストに追加しました', 'success');
      view.navigate(returnHref);
    } catch (err) { status.textContent = friendlyError(err); }
    finally {
      saving = results.inert = file.disabled = source.disabled = ai.disabled = match.disabled = false;
      update();
    }
  });
}
