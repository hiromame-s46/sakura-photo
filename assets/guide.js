'use strict';

// Show the public-comment guide once per account on this device, including
// accounts that saw the old guide. Settings can always reopen it.
const photoGuideVersion = '2';
function guideSeenKey() { return 'pv_guide_seen_' + state.user.id; }
function maybeShowPhotoGuide() {
  if (photosOffline || !state.user || document.querySelector('dialog[open]')) return;
  if (storageGet(guideSeenKey()) !== photoGuideVersion) openPhotoGuide();
}

function openPhotoGuide() {
  const dialog = $('#photo-guide');
  if (dialog.open || !state.user) return;
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const body = $('.guide-body', dialog);
  const mascot = $('.guide-character', dialog);
  const speech = $('.guide-speech', dialog);
  const title = $('#guide-title');
  const drive = $('#guide-drive');
  const next = $('#guide-next');
  const tryButton = $('#guide-try');
  const motion = matchMedia('(prefers-reduced-motion: no-preference)');
  const hasLayout = typeof mountLayoutChoice === 'function' && Boolean($('#layout-choice'));
  const pages = [
    { scene: 'welcome', title: '大好きな一枚を、\nいつもそばに。', copy: '生写真の整理も、トレードも、櫻フォトで。' },
    { scene: 'layout', title: '使い方を選ぼう', copy: '下のタブによく使う機能を表示します。', speech: 'どっちにする？',
      tip: 'あとから「設定」で変えられます。所持を登録しただけで募集が公開されることはありません。' },
    { scene: 'collection', title: 'あと1枚でコンプ', copy: '衣装ごとに、持っているポーズがわかります。',
      tip: '「＋」でヒキを追加してみましょう。練習用なので、実際の所持枚数は変わりません。' },
    { scene: 'scan', title: '写真を追加しよう', copy: '「追加」で写真ごとに枚数を登録します。', speech: '並べて撮ってね',
      tip: '撮影した画像を暗号化してサーバーに送り、復号して読み取ります。登録前に結果を確認しましょう。' },
    { scene: 'trade', title: '交換相手を探そう', copy: '譲れる写真と欲しい写真を選んで、募集を公開。', speech: '条件が合うかな？',
      tip: '手渡しは人目のある場所で。会場での交換にはQRコードが使えます。' },
    { scene: 'drive', title: '画像も一緒に保存', copy: '枚数は櫻フォトに、画像は自分のDriveに。', speech: '接続はあとでもOK',
      tip: '募集に載せた画像は、募集を見る人にも表示されます。交換相手が保存しても元の画像は自分のDriveに残ります。' },
    { scene: 'ios', title: 'すぐに開けるように', copy: 'ホーム画面からワンタップで起動できます。', speech: 'また会おうね',
      tip: '「ウェブアプリとして開く」があればオンにして、「追加」をタップしてください。' },
  ];
  const getPages = () => pages.filter(({ scene }) => {
    if (scene === 'layout') return hasLayout;
    if (scene === 'ios') return ios && !installed;
    if (scene === 'trade') return !hasLayout || !collectionLayout();
    return true;
  });
  let steps = getPages();
  let index = 0;
  if (hasLayout) mountLayoutChoice($('#guide-layout'), () => {
    steps = getPages();
    draw();
  });

  function showExample(complete) {
    tryButton.setAttribute('aria-pressed', String(complete));
    tryButton.setAttribute('aria-label', complete ? '練習用のヒキを外す' : 'ヒキを1枚追加する練習');
    $('#guide-count').textContent = complete ? '4 / 4　コンプリート！' : '3 / 4';
    speech.textContent = complete ? 'そろったね！' : '＋を押してみて';
    body.classList.toggle('is-complete', complete);
    title.textContent = complete ? '4ポーズそろった！' : steps[index].title;
    $('#guide-tip').textContent = complete ? 'そろったセットやダブりは「一覧」で確認できます。' : steps[index].tip;
  }
  tryButton.onclick = () => showExample(tryButton.getAttribute('aria-pressed') !== 'true');

  function showDriveState() {
    const connected = hasPhotoDrive();
    $('#guide-drive-title').textContent = connected ? 'Google Driveに接続済み' : 'Google Driveを使う';
    drive.hidden = connected || photosOffline;
    speech.textContent = connected ? '準備できたよ！' : steps[index].speech;
  }
  function draw(direction = 0) {
    const { scene, title: heading, copy, tip, speech: line } = steps[index];
    const last = index === steps.length - 1;
    const start = direction && motion.matches && mascot.animate ? mascot.getBoundingClientRect() : null;
    dialog.dataset.scene = scene;
    body.classList.remove('is-complete');
    $('#guide-progress').max = steps.length - 1;
    $('#guide-progress').value = index;
    $('#guide-number').textContent = index + '/' + (steps.length - 1);
    title.textContent = heading;
    $('#guide-copy').textContent = copy;
    $('#guide-tip').textContent = tip || '';
    speech.textContent = line || '';
    $('#guide-layout').hidden = scene !== 'layout';
    for (const panel of $$('[data-example]', dialog)) panel.hidden = panel.dataset.example !== scene;
    $('#guide-privacy').hidden = scene !== 'scan' && scene !== 'drive';
    if (scene === 'collection') showExample(false);
    if (scene === 'drive') showDriveState();
    $('#guide-close').textContent = last ? '閉じる' : 'スキップ';
    next.textContent = index === 0 ? '使い方を見る' : last ? '櫻フォトをはじめる' : '次へ';
    dialog.scrollTop = 0;
    if (start) {
      // Keep the same character in the frame as the camera pulls back to show the controls.
      mascot.getAnimations().forEach(animation => animation.cancel());
      const end = mascot.getBoundingClientRect();
      const dx = start.x - end.x, dy = start.y - end.y;
      if (end.width && Math.abs(start.width - end.width) > 2) {
        mascot.animate([{ transform: `translate(${dx}px,${dy}px) scale(${start.width / end.width})` },
          { transform: 'none' }], { duration: 630, easing: 'cubic-bezier(.2,.78,.25,1)' });
      }
      for (const node of [$('.guide-paper', dialog), $('.guide-heading', dialog)]) {
        node.animate([{ opacity: 0, transform: 'translateY(15px)' }, { opacity: 1, transform: 'none' }],
          { duration: 330, easing: 'ease-out' });
      }
    }
    if (dialog.open && direction) title.focus({ preventScroll: true });
  }
  function move(delta) {
    if (index + delta < 0 || index + delta >= steps.length) return;
    index += delta;
    draw(delta);
  }
  $('#guide-prev').onclick = () => move(-1);
  $('#guide-close').onclick = $('#guide-skip').onclick = () => dialog.close();
  next.onclick = () => index === steps.length - 1 ? dialog.close() : move(1);
  dialog.onkeydown = event => {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === 'ArrowLeft') move(-1);
    if (event.key === 'ArrowRight') move(1);
  };

  // Allow vertical scrolling and pinch zoom. Swiping cannot accidentally finish the guide.
  let start;
  body.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('a,button')) return;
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
  document.addEventListener('photo-drive-change', updateDrive);
  dialog.addEventListener('close', () => {
    document.removeEventListener('photo-drive-change', updateDrive);
  }, { once: true });
  refreshPhotoIcons();
  draw();
  dialog.showModal();
  title.focus({ preventScroll: true });
  storageSet(guideSeenKey(), photoGuideVersion);
}
