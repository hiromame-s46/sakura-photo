'use strict';

function mountSettings(view) {
  const { $, toast } = view;

  /* 設定ページ（作り直し版） */

  function backupStamp(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getFullYear() % 100)}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  }

  function renderOfflineSetting() {
    $('#st-offline-state').textContent = canKeepOffline() ? 'オフライン対応中' : '未保存';
  }
  $('#st-offline').addEventListener('click', async event => {
    const button = event.currentTarget;
    const remove = canKeepOffline();
    const message = remove ? 'この端末に保存した所持・欲しい写真を削除しますか？'
      : 'この端末に所持・欲しい写真の内容を24時間保存します。共有端末では、利用後に端末から削除できます。';
    if (!await confirmDialog(message, { okLabel: remove ? '端末から削除' : '保存する', danger: remove })) return;
    button.disabled = true;
    try {
      if (remove) await discardOfflineCollection(state.user.id);
      else await enableOfflinePhotos();
      toast(remove ? '端末から削除しました' : '所持・欲しい写真を保存しました', 'success');
    } catch (err) { toast(friendlyError(err), 'error'); }
    finally { renderOfflineSetting(); button.disabled = false; }
  });
  if (state.user?.photos_admin === true) {
    const admin = document.createElement('a');
    admin.href = 'admin.php';
    admin.className = 'st-row st-tap';
    admin.innerHTML = '<span class="st-row-label">管理画面</span><i data-photo-icon="chevron-right"></i>';
    $('#st-logout').before(admin);
    refreshPhotoIcons();
  }
  $('#st-guide').addEventListener('click', () => openPhotoGuide());
  $('#st-trade-guide').addEventListener('click', () => openPhotoGuide('trade'));
  const compact = $('#st-compact');
  const progress = $('#compact-progress');
  let running = false, stop = false;
  async function compactPhotos() {
    if (running) {
      stop = true;
      compact.disabled = true;
      progress.textContent = '処理中の写真を確認してから停止します。';
      return;
    }
    if (!hasPhotoDrive()) return toast('オンラインでGoogle Driveに接続してください。');
    const owner = state.user.id;
    if (!await confirmDialog('保存済みの所持写真をデフォルト画質（長辺1,024px）に圧縮します。元の画質には戻せません。原本は確認後にDriveのゴミ箱へ移します。必要な原本は事前に別の場所へ保存してください。', {danger:true, okLabel:'一括圧縮する'})) return;
    running = true;
    stop = false;
    compact.classList.remove('hidden');
    progress.classList.remove('hidden');
    progress.textContent = '写真を確認しています…';
    let done = 0, count = 0, kept = 0, bytes = 0;
    const request = id => api(driveEndpoint + 'compact', {
      method:'POST', timeout:180000, body:JSON.stringify({id}),
      headers:{'Content-Type':'application/json','X-Photos-Account':String(owner)}
    });
    try {
      const {ids} = await request();
      for (const id of ids) {
        if (stop || !hasPhotoDrive() || state.user.id !== owner) { stop = true; break; }
        progress.textContent = (done+1) + ' / ' + ids.length + ' 枚を確認中 · 画面を閉じずにお待ちください';
        const result = await request(id);
        if (result.saved) { count++; bytes += result.saved; }
        if (result.kept) kept++;
        done++;
      }
      progress.textContent = (stop ? '停止' : '完了') + ' · ' + done + '枚中' + count + '枚を圧縮（画像サイズ合計 −' + (bytes/1048576).toFixed(2) + ' MB）' +
        (kept ? ' 原本がDriveに' + kept + '枚残っています。' : '') + ' ゴミ箱の中身も容量に含まれます。';
    } catch {
      progress.textContent = done + '枚確認後に中断しました。接続と空き容量を確認して再実行してください。処理済みの写真は飛ばします。';
    } finally {
      running = compact.disabled = false;
      compact.classList.add('hidden');
    }
  }
  compact.onclick = compactPhotos;
  const qualityValue = $('#st-quality-value');
  const qualities = [
    { value: 'standard', label: 'デフォルト', edge: '1,024' },
    { value: 'high', label: '高画質', edge: '1,600' },
  ];
  let currentQuality = qualities[highQualityPhotos() ? 1 : 0];
  qualityValue.textContent = currentQuality.label;
  $('#st-quality').addEventListener('click', async () => {
    const choices = qualities.map(option => ({
      value: option.value,
      label: option.label + '（長辺 ' + option.edge + 'px）' + (option === currentQuality ? ' ✓' : ''),
      primary: option === currentQuality,
    }));
    if (!running) choices.push({ value: 'compact', label: '保存済みの写真を一括圧縮' });
    const selected = await choiceDialog('写真の保存画質', choices, {
      detail: '容量を抑えるならデフォルト、細部を残すなら高画質がおすすめです。この端末で今後Driveに保存する写真に適用します。一括圧縮は保存済みの写真が対象です。',
    });
    if (!selected || selected === currentQuality.value || !qualityValue.isConnected) return;
    if (selected === 'compact') return compactPhotos();
    if (!storageSet(storageQualityKey(), selected)) toast('設定はこのタブを閉じるまで有効です。');
    currentQuality = qualities.find(option => option.value === selected);
    qualityValue.textContent = currentQuality.label;
  });
  const tradeTab = $('#st-trade-tab');
  tradeTab.checked = storageGet(tradeTabKey()) !== '1';
  tradeTab.addEventListener('change', () => {
    if (!storageSet(tradeTabKey(), tradeTab.checked ? '0' : '1')) toast('設定はこのタブを閉じるまで有効です。');
    updateTradeTab('settings');
  });
  $('#st-about').addEventListener('click', () => { location.href = './?about=1'; });
  $('#st-drive').addEventListener('click', () => {
    if (hasPhotoDrive()) toast('Google Driveに接続済みです。');
    else showPhotoDrivePrompt();
  });
  $('#st-backup').addEventListener('click', async event => {
    const button = event.currentTarget;
    if (!hasPhotoDrive()) { showPhotoDrivePrompt(); return; }
    button.disabled = true;
    try {
      const result = await runPhotoBackup(true);
      const message = {
        saved: 'Google Driveの「櫻フォト/所持枚数」に保存しました',
        unchanged: '最新の所持枚数は保存済みです',
        empty: '保存できる所持記録がまだありません',
        busy: '保存中です。少し待ってからご確認ください',
      }[result.status] || (result.status === 'pending'
        ? `少し前に保存したばかりです。${Math.ceil(result.retry_after / 60)}分ほど後に自動で保存します`
        : 'Google Driveに接続してからお試しください');
      toast(message, result.status === 'saved' || result.status === 'unchanged' ? 'success' : undefined);
    } catch (err) { toast(friendlyError(err), 'error'); }
    finally { button.disabled = false; }
  });
  $('#st-drive-disconnect').addEventListener('click', async event => {
    const button = event.currentTarget;
    if (!await confirmDialog('Google Driveとの接続を解除しますか？保存済みの写真はGoogle Driveに残ります。', { okLabel: '接続を解除' })) return;
    button.disabled = true;
    try {
      await disconnectPhotoDrive();
      toast('Google Driveとの接続を解除しました。', 'success');
    } catch (err) { toast(friendlyError(err), 'error'); }
    finally { button.disabled = false; }
  });
  $('#st-export').addEventListener('click', async () => {
    const btn = $('#st-export');
    setBtnLoading(btn, true);
    try {
      // Drive のバックアップと同じ形式（取得日を含む）をサーバーで作る
      const { csv, count } = await fetchApi('api/holdings.php?action=csv', { cache: 'no-store' });
      if (!count) {
        toast('書き出せる所持記録がありません。写真を登録してからお試しください。', 'error');
        return;
      }
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `所持枚数_${backupStamp()}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('所持リストを書き出しました', 'success');
    } catch (err) {
      toast(friendlyError(err), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  });
  const restoreDialog = $('#st-restore-dialog');
  const restoreButton = $('#st-restore-confirm');
  const restoreSummary = $('#st-restore-summary');
  let restoreCsv;
  let restoreVersion = 0;
  function showRestoreError(err) {
    const code = err.data?.error;
    if (code === 'invalid_collection_csv') {
      restoreSummary.textContent = err.data.line ? `CSVの${err.data.line}行目をカタログと照合できませんでした。`
        : '櫻フォトから書き出したUTF-8のCSVを選んでください。';
    } else if (code === 'empty_collection_csv') {
      restoreSummary.textContent = 'CSVに所持記録がありません。';
    } else {
      restoreSummary.textContent = friendlyError(err);
    }
  }
  $('#st-restore').addEventListener('click', () => $('#st-restore-file').click());
  $('#st-restore-close').addEventListener('click', () => restoreDialog.close());
  $('#st-restore-file').addEventListener('change', async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    const version = ++restoreVersion;
    restoreCsv = null;
    restoreButton.disabled = true;
    restoreSummary.textContent = 'CSVの内容を確認しています…';
    $('#st-restore-sample').replaceChildren();
    restoreDialog.setAttribute('tabindex', '-1');
    restoreDialog.showModal();
    restoreDialog.focus({ preventScroll: true });
    if (file.size > 4 * 1024 * 1024) {
      restoreSummary.textContent = 'CSVが大きすぎます。4MB以下のCSVを選んでください。';
      return;
    }
    try {
      const csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      const plan = await post('api/holdings.php', { action: 'restore_preview', csv });
      if (!restoreDialog.open || version !== restoreVersion) return;
      restoreSummary.textContent = plan.types ? `${plan.types}種・${plan.quantity}枚を追加できます。` : '補う必要がある所持枚数はありません。';
      for (const item of plan.sample) {
        const li = document.createElement('li');
        li.textContent = [item.member_name, item.kind_name, item.pose, `+${item.quantity}枚`].join(' ・ ');
        $('#st-restore-sample').append(li);
      }
      restoreCsv = csv;
      restoreButton.disabled = !plan.types;
    } catch (err) {
      if (!restoreDialog.open || version !== restoreVersion) return;
      if (err instanceof TypeError && !err.message.includes('fetch')) {
        restoreSummary.textContent = 'UTF-8で書き出したCSVを選んでください。';
      } else showRestoreError(err);
    }
  });
  restoreButton.addEventListener('click', async () => {
    if (!restoreCsv || restoreButton.disabled) return;
    restoreButton.disabled = true;
    $('#st-restore-close').disabled = true;
    try {
      const plan = await post('api/holdings.php', { action: 'restore', csv: restoreCsv });
      restoreDialog.close();
      toast(plan.quantity ? `${plan.quantity}枚の所持記録を復元しました` : 'すでに復元済みです', 'success');
    } catch (err) {
      showRestoreError(err);
      restoreButton.disabled = false;
    } finally {
      $('#st-restore-close').disabled = false;
    }
  });
  restoreDialog.addEventListener('cancel', event => { if ($('#st-restore-close').disabled) event.preventDefault(); });

  $('#st-logout').addEventListener('click', async () => {
    if (await confirmDialog('ログアウトしますか？', { okLabel: 'ログアウト' })) doLogout();
  });

  renderOfflineSetting();
  const u = state.user || {};
  const name = u.display_name || u.username || '';
  $('#st-name').textContent = name || 'ログイン中';
  $('#st-id').textContent = u.id ? 'Buddies ID: ' + u.id : '';
  renderAvatar($('#st-avatar'), name, u.user_icon);
  photoDriveStatus();
}
