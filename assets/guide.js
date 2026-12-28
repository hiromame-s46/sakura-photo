'use strict';

// はじめての案内は端末・アカウントごとに一度。トレードの案内とは独立している。
const photoGuideVersion = '3';
function guideSeenKey() { return 'pv_guide_seen_' + state.user.id; }
function maybeShowPhotoGuide() {
  if (photosOffline || !state.user || document.querySelector('dialog[open]')) return;
  if (storageGet(guideSeenKey()) !== photoGuideVersion) openPhotoGuide();
}

function openPhotoGuide(mode = 'welcome') {
  const dialog = $('#photo-guide');
  if (dialog.open || !state.user) return;
  const trade = mode === 'trade';
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const body = $('.guide-body', dialog);
  const speech = $('.guide-speech', dialog);
  const title = $('#guide-title');
  const drive = $('#guide-drive');
  const next = $('#guide-next');
  const motion = matchMedia('(prefers-reduced-motion: no-preference)');
  const steps = trade ? [
    { scene: 'offer', title: 'はじめてのトレード', copy: 'まずは、譲る写真と求める写真を選びます。', speech: 'どの一枚にする？',
      tip: 'リストを作っただけでは公開されません。受け渡し方法と公開範囲を選び、確認してから募集を公開します。' },
    { scene: 'talk', title: '募集にコメントしよう', copy: '気になる募集を開いて、交換条件を相談します。', speech: '返信もみんなに見えるよ',
      tip: '公開コメントに住所・電話番号・追跡番号などの個人情報は書かないでください。' },
    { scene: 'plan', title: '決まったら、交換予定へ', copy: '「トレード」の「交換予定」から登録します。', speech: '約束を忘れずに',
      tip: '予定は自分用の記録です。予定を登録しただけでは所持枚数は変わりません。' },
    { scene: 'handoff', title: '受け渡しを記録しよう', copy: '相手と写真・枚数をもう一度確かめましょう。', speech: '交換できたね！',
      tip: '手渡しは人目のある場所で。会場のルールを守り、無理な交換は断りましょう。' },
  ] : [
    { scene: 'welcome', title: '大好きな一枚を、\nいつもそばに。', copy: '櫻坂46の生写真を、集めて、見返して、交換する。' },
    { scene: 'scan', title: '一枚、撮ってみよう', copy: '名前の帯まで入るように、真上から撮影します。', speech: '写真を用意してね' },
    { scene: 'collection', title: 'あと一枚が、すぐわかる', copy: 'メンバーでも衣装でも、見たい順に整理できます。', speech: 'ヒキでコンプ！',
      tip: '欲しい写真はハートから。自分だけのリストにまとめておけます。' },
    { scene: 'trade', title: 'ダブりを、次の一枚に', copy: '譲る写真と求める写真を選んで、トレードを募集。', speech: '一緒に探そう',
      tip: '所持一覧は自分専用です。募集に載せる内容は公開前に選べます。' },
    { scene: 'drive', title: '写真も一緒に保存', copy: '枚数は櫻フォトに、画像は自分のDriveに。', speech: '接続はあとでもOK',
      tip: '募集に掲載した画像は、募集を見る人にも表示されます。交換相手が保存しても元の画像は自分のDriveに残ります。' },
  ];
  if (!trade && ios && !installed) steps.push({
    scene: 'ios', title: 'すぐに開けるように', copy: 'ホーム画面からワンタップで起動できます。', speech: 'また会おうね',
    tip: '「ウェブアプリとして開く」があればオンにして、「追加」をタップしてください。',
  });
  let index = 0;
  const lesson = trade ? null : guideCameraLesson(dialog, () => steps[index].scene === 'scan');
  const ctl = new AbortController();
  function showDriveState() {
    const connected = hasPhotoDrive();
    $('#guide-drive-title').textContent = connected ? 'Google Driveに接続済み' : 'Google Driveを使う';
    drive.hidden = connected || photosOffline;
    speech.textContent = connected ? '準備できたよ！' : steps[index].speech;
  }
  function draw(direction = 0) {
    const { scene, title: heading, copy, tip, speech: line } = steps[index];
    const last = index === steps.length - 1;
    const intro = scene === 'welcome';
    dialog.dataset.scene = scene;
    $('#guide-progress').max = steps.length;
    $('#guide-progress').value = index + 1;
    $('#guide-number').textContent = (index + 1) + ' / ' + steps.length;
    $('#guide-prev').disabled = index === 0;
    title.textContent = heading;
    $('#guide-copy').textContent = copy;
    $('#guide-tip').textContent = tip || '';
    speech.textContent = line || '';
    for (const node of $$('.guide-example', dialog)) node.hidden = node.dataset.example !== scene;
    $('#guide-privacy').hidden = !['scan', 'drive', 'talk'].includes(scene);
    if (scene === 'drive') showDriveState();
    $('#guide-close').textContent = last || trade ? '閉じる' : 'スキップ';
    $('#guide-skip').textContent = 'ガイドをスキップ';
    next.replaceChildren(intro ? '使い方を見る' : last ? (trade ? '案内を閉じる' : '櫻フォトをはじめる') : '次へ',
      photoIcons.create(last ? 'check' : 'arrow-right'));
    if (scene === 'scan') lesson.show();
    dialog.scrollTop = 0;
    if (direction && motion.matches && title.animate) {
      for (const node of [$('.guide-paper', dialog), $('.guide-heading', dialog)]) {
        node.animate([{ opacity: 0, transform: 'translateX(' + (18 * direction) + 'px)' }, { opacity: 1, transform: 'none' }],
          { duration: 290, easing: 'cubic-bezier(.18,.82,.3,1)' });
      }
    }
    if (dialog.open && direction) title.focus({ preventScroll: true });
  }
  function move(delta) {
    if (lesson?.saving || index + delta < 0 || index + delta >= steps.length) return;
    if (steps[index].scene === 'scan') lesson.pause();
    index += delta;
    draw(delta);
  }
  $('#guide-prev').onclick = () => move(-1);
  $('#guide-close').onclick = $('#guide-skip').onclick = () => { if (!lesson?.saving) dialog.close(); };
  next.onclick = () => index === steps.length - 1 ? dialog.close() : move(1);
  dialog.oncancel = event => { if (lesson?.saving) event.preventDefault(); };
  dialog.onkeydown = event => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.target.closest('input,textarea,select,#guide-result')) return;
    if (event.key === 'ArrowLeft') move(-1);
    if (event.key === 'ArrowRight') move(1);
  };
  let start;
  body.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('a,button,input,select,label,#guide-result')) return;
    start = { id: event.pointerId, x: event.clientX, y: event.clientY };
    body.setPointerCapture(event.pointerId);
  };
  body.onpointerup = event => {
    if (event.pointerId !== start?.id) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    start = null;
    if (Math.abs(dx) >= 45 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1);
  };
  body.onpointercancel = body.onlostpointercapture = () => { start = null; };
  const updateDrive = () => { if (dialog.open && steps[index].scene === 'drive') showDriveState(); };
  drive.onclick = async () => { await showPhotoDrivePrompt(); updateDrive(); };
  document.addEventListener('photo-drive-change', updateDrive, { signal: ctl.signal });
  dialog.addEventListener('close', () => {
    ctl.abort();
    lesson?.dispose();
    dialog.onkeydown = dialog.oncancel = next.onclick = drive.onclick = null;
    body.onpointerdown = body.onpointerup = body.onpointercancel = body.onlostpointercapture = null;
  }, { once: true });
  refreshPhotoIcons();
  draw();
  dialog.showModal();
  title.focus({ preventScroll: true });
  if (!trade) storageSet(guideSeenKey(), photoGuideVersion);
}


// 2枚目は、見本と実際の登録の境界を明示する。見本の値を送信する経路は持たない。
function guideCameraLesson(dialog, isCurrent) {
  const ctl = new AbortController();
  const { signal } = ctl;
  const start = $('#guide-camera-start');
  const result = $('#guide-result');
  const form = $('#guide-form');
  const member = $('#guide-member');
  const kind = $('#guide-kind');
  const poses = $('#guide-pose');
  const image = $('#guide-photo');
  const manual = $('#guide-manual');
  const submit = $('#guide-submit');
  const retry = $('#guide-retry');
  const status = $('#guide-read-status');
  const heading = $('#guide-read-title');
  const error = $('#guide-error');
  const account = state.user.id;
  let sample = false, saving = false, saved = false, selecting = false;
  let preview, scan, quantity, choice, operation, version = 0;
  let groups = [];
  const brief = (title, message) => { heading.textContent = title; status.textContent = message; };
  const valid = () => dialog.open && !signal.aborted && isCurrent() && account === state.user?.id;
  const on = (id, fn, name = 'click') => $('#' + id).addEventListener(name, fn, { signal });
  const nameKey = str => normalizeJa(str).replace(/\s+/g, '');
  const exampleGroups = name => ['春の制服', '白いワンピース'].map((kind_name, i) => ({
    member_name: name, kind_name, poses: ['ヨリ', 'チュウ', '座り', 'ヒキ'].map((pose, j) => ({ pose, catalog_id: i * 4 + j + 1 })),
  }));

  function clearPhoto() {
    version++;
    scan?.abort();
    if (preview) URL.revokeObjectURL(preview);
    preview = null;
    image.removeAttribute('src');
    image.hidden = true;
    $('#guide-camera').value = $('#guide-gallery').value = '';
  }
  function reset() {
    clearPhoto();
    sample = saved = selecting = false;
    groups = [];
    operation = choice = null;
    manual.hidden = form.hidden = result.hidden = true;
    start.hidden = false;
    error.textContent = '';
    retry.disabled = false;
    retry.textContent = '写真を選び直す';
    member.replaceChildren();
    kind.replaceChildren();
    poses.replaceChildren();
    form.inert = false;
    dialog.classList.remove('guide-editing', 'guide-saved');
    $('#guide-take').disabled = $('#guide-choose').disabled = photosOffline;
    if (isCurrent()) show();
  }
  function show() {
    const editing = !result.hidden;
    dialog.classList.toggle('guide-editing', editing && !saved);
    dialog.classList.toggle('guide-saved', saved);
    $('#guide-title').textContent = saved ? (sample ? '練習できたね！' : '一覧に入りました！')
      : editing ? '写真の内容を確認' : '一枚、撮ってみよう';
    $('#guide-copy').textContent = editing
      ? sample ? '見本で練習中です。所持枚数は変わりません。' : saved ? '「一覧」に所持枚数を登録しました。画像は保存していません。' : 'メンバーを確認して、衣装・ポーズ・枚数を選びます。'
      : '名前の帯まで入るように、真上から撮影します。';
    $('.guide-speech', dialog).textContent = saved ? 'できたね！' : editing ? '合っているかな？' : '写真を用意してね';
    $('#guide-next').replaceChildren(saved ? '次へ' : editing ? '登録せずに次へ' : '撮影をスキップ', photoIcons.create('arrow-right'));
    dialog.scrollTop = 0;
  }
  function syncQuantity(n) {
    quantity = Math.min(99, Math.max(1, n));
    $('#guide-amount').textContent = quantity + '枚';
    $('#guide-minus').disabled = quantity <= 1;
    $('#guide-plus').disabled = quantity >= 99;
    submit.textContent = sample ? '練習を完了する' : quantity + '枚を所持に登録';
    submit.disabled = !choice || saving || saved;
  }
  function drawPoses() {
    choice = null;
    poses.replaceChildren();
    const group = groups[kind.selectedIndex - 1];
    for (const card of group?.poses || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = card.pose;
      button.setAttribute('aria-pressed', 'false');
      button.onclick = () => {
        choice = card;
        for (const node of poses.children) node.setAttribute('aria-pressed', String(button === node));
        syncQuantity(quantity);
      };
      poses.append(button);
    }
    if (group?.poses.length === 1) poses.firstChild.click();
    syncQuantity(quantity);
  }
  async function chooseMember(suggestedKind) {
    const current = ++version;
    const name = member.value;
    groups = [];
    kind.replaceChildren(new Option(name ? '衣装を読み込み中…' : 'メンバーを選んでください', ''));
    kind.disabled = true;
    error.textContent = '';
    drawPoses();
    if (!name) return;
    try {
      const available = sample ? exampleGroups(name) : (await api('api/catalog.php?' +
        new URLSearchParams({ action: 'member_kinds', member: name }), { signal })).groups;
      if (!valid() || current !== version) return;
      groups = available;
      kind.replaceChildren(new Option('衣装を選択', ''), ...groups.map(g => new Option(g.kind_name, g.kind_name)));
      kind.disabled = !groups.length;
      if (!groups.length) error.textContent = 'このメンバーの衣装がまだありません。別のメンバーを選んでください。';
      if (groups.some(g => g.kind_name === suggestedKind)) kind.value = suggestedKind;
      drawPoses();
    } catch (err) {
      if (current !== version) return;
      kind.replaceChildren(new Option('衣装を取得できませんでした', ''));
      error.textContent = friendlyError(err);
    }
  }
  async function displayMembers(members, face, printed) {
    const find = name => name && members.find(m => nameKey(m.name) === nameKey(name))?.name;
    const fromFace = find(face?.name);
    const fromText = find(printed.top_members?.[0]?.score >= .65 ? printed.top_members[0].name : printed.groups?.[0]?.member_score >= .65 ? printed.groups[0].member_name : '');
    const mismatch = fromFace && fromText && fromFace !== fromText;
    const name = mismatch ? '' : fromFace || fromText;
    member.replaceChildren(new Option('メンバーを選択', ''), ...members.map(m => new Option(m.name, m.name)));
    if (name) member.value = name;
    brief(name ? (sample ? '判定例　' : '判定候補　') + name : 'メンバーを選んでください',
      sample ? '見本のメンバーです。衣装を選んでみましょう。'
        : mismatch ? '顔と名前の帯の判定が異なります。写真を見て選んでください。'
        : name ? '違っていたら下のメニューで変更できます。' : '自動で判定できないときも手動で登録できます。');
    selecting = false;
    form.hidden = false;
    const suggested = printed.groups?.find(g => g.member_name === name && g.kind_score >= .9);
    await chooseMember(suggested?.kind_name);
  }

  async function begin(file) {
    if (saving || !valid()) return;
    reset();
    sample = !file;
    quantity = 1;
    selecting = true;
    start.hidden = true;
    result.hidden = false;
    brief('メンバーを判定中…', '判定後に写真と候補を見比べてください。');
    show();
    const request = scan = new AbortController();
    const current = ++version;
    const live = () => valid() && current === version && !request.signal.aborted;
    try {
      if (sample) {
        const examples = [{ name: 'さくら' }, { name: 'ひより' }];
        return await displayMembers(examples, examples[0], {});
      }
      if (file.type && !file.type.startsWith('image/')) throw new Error('photo_file');
      preview = URL.createObjectURL(file);
      image.src = preview;
      image.hidden = false;
      const partial = [];
      const recognize = async () => {
        await ensurePhotoScan();
        if (!live()) return [];
        const photo = await loadImg(preview);
        if (!live()) return [];
        const canvas = makeMasterCanvas(photo, 2100);
        const printed = async () => {
          const read = await openPhotoOCR(request.signal);
          if (!live()) return {};
          const text = (await read(photoFooter(canvas, false), 'block')).slice(0, 150);
          if (!live() || !text) return {};
          return api('api/match.php', { method: 'POST', signal: request.signal, body: JSON.stringify({ text }) });
        };
        return Promise.all([
          detectPhotoMember(canvas, request.signal).then(value => partial[0] = value).catch(() => null),
          printed().then(value => partial[1] = value).catch(() => ({})),
        ]);
      };
      // カタログの読み込み後は、利用者がいつでも手動選択へ切り替えられる。
      const resultReady = Promise.race([recognize().catch(() => []), new Promise(resolve => {
        const limit = setTimeout(() => resolve(partial), 16000);
        manual.addEventListener('click', () => resolve([]), { once: true, signal: request.signal });
        request.signal.addEventListener('abort', () => { clearTimeout(limit); resolve([]); }, { once: true });
      })]);
      const catalog = await api('api/catalog.php?action=members', { signal: request.signal });
      if (!live()) return;
      manual.hidden = false;
      const [face, printed = {}] = await resultReady;
      if (!live()) return;
      manual.hidden = true;
      request.abort();
      await displayMembers(catalog.members, face, printed);
    } catch (err) {
      if (!valid() || current !== version) return;
      request.abort();
      manual.hidden = true;
      selecting = false;
      brief('読み取りをお休みしています', '写真を選び直すか、見本で練習できます。');
      error.textContent = err.message === 'photo_file' ? '写真を選んでください。' : friendlyError(err);
    }
  }
  on('guide-take', () => $('#guide-camera').click());
  on('guide-choose', () => $('#guide-gallery').click());
  for (const id of ['guide-camera', 'guide-gallery']) on(id, event => {
    const file = event.target.files?.[0];
    if (file) begin(file);
  }, 'change');
  on('guide-sample', () => begin());
  on('guide-member', () => {
    brief(member.value ? '選択中　' + member.value : 'メンバーを選んでください',
      sample ? '見本のメンバーです。衣装を選んでみましょう。' : '写真と見比べて衣装を選んでください。');
    chooseMember();
  }, 'change');
  on('guide-kind', drawPoses, 'change');
  on('guide-minus', () => syncQuantity(quantity - 1));
  on('guide-plus', () => syncQuantity(quantity + 1));
  on('guide-amount', () => openTenkey(quantity, syncQuantity, 1, 99));
  on('guide-retry', reset);
  on('guide-submit', async () => {
    if (!valid() || !choice || saving || saved || !member.value || !kind.value) return;
    error.textContent = '';
    saving = retry.disabled = submit.disabled = form.inert = true;
    $('#guide-next').disabled = $('#guide-prev').disabled = $('#guide-close').disabled = true;
    const details = [member.value, kind.value, choice.pose, quantity + '枚'].join(' ・ ');
    try {
      if (!sample) {
        // 通信が途切れた場合も、同じ確定操作を二重に登録しない。
        const key = choice.catalog_id + ':' + quantity;
        if (operation?.key !== key) operation = { key, id: uuid() };
        submit.textContent = '登録中…';
        await post('api/holdings.php', { action: 'add', operation_id: operation.id, items: [{ catalog_id: choice.catalog_id, quantity }] });
        if (state.user?.id === account) document.dispatchEvent(new Event('photo-guide-saved'));
      }
      if (!valid()) return;
      saved = form.hidden = true;
      brief(sample ? '登録の練習が完了しました' : '所持に登録しました', details);
      retry.textContent = sample ? '実際に撮ってみる' : 'もう一枚登録する';
      show();
      $('#guide-next').focus({ preventScroll: true });
    } catch (err) {
      error.textContent = friendlyError(err);
    } finally {
      saving = retry.disabled = form.inert = false;
      $('#guide-next').disabled = $('#guide-prev').disabled = $('#guide-close').disabled = false;
      syncQuantity(quantity);
    }
  });
  reset();
  return {
    show, get saving() { return saving; },
    pause() {
      if (selecting || (!saved && !form.hidden && kind.disabled)) reset();
      dialog.classList.remove('guide-editing', 'guide-saved');
    },
    dispose() { ctl.abort(); reset(); },
  };
}
