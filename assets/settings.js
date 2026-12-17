'use strict';

function mountSettings(view) {
  const { $, toast } = view;

  /* 設定ページ（作り直し版） */

  function csvCell(v) {
    const raw = String(v ?? '');
    const s = /^[=+@\-\r\n\t＝＋＠－]/u.test(raw) ? "'" + raw : raw;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function ymd(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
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
  /* メッセージの通知（トレードの相談に返事が来たら知らせる） */
  async function renderPushSetting() {
    const value = await pushState().catch(() => 'unsupported');
    const note = $('#st-push-note');
    $('#st-push-state').textContent = { on: 'オン', off: 'オフ', denied: '未許可', install: 'ホーム画面から', unsupported: '非対応' }[value];
    $('#st-push').setAttribute('aria-pressed', String(value === 'on'));
    const hint = value === 'install' ? pushErrorText({ code: 'push_install' })
      : value === 'denied' ? pushErrorText({ code: 'push_denied' })
      : value === 'on' ? 'トレードの相談にメッセージが届くと、この端末に通知します。通知に本文は表示されません。' : '';
    note.textContent = hint;
    note.classList.toggle('hidden', !hint);
  }
  $('#st-push').addEventListener('click', async event => {
    const button = event.currentTarget;
    const value = await pushState().catch(() => 'unsupported');
    if (value === 'install' || value === 'denied' || value === 'unsupported') { renderPushSetting(); toast(pushErrorText({ code: 'push_' + (value === 'denied' ? 'denied' : value) })); return; }
    button.disabled = true;
    try {
      if (value === 'on') { await disablePush(); toast('通知をオフにしました', 'success'); }
      else { await enablePush(); toast('通知をオンにしました', 'success'); }
    } catch (err) { toast(pushErrorText(err), 'error'); }
    finally { button.disabled = false; renderPushSetting(); }
  });
  renderPushSetting();
  if (state.user?.photos_admin === true) {
    const admin = document.createElement('a');
    admin.href = 'admin.php';
    admin.className = 'st-row st-tap';
    admin.innerHTML = '<span class="st-row-label">管理画面</span><i data-lucide="chevron-right"></i>';
    $('#st-logout').before(admin);
    refreshPhotoIcons();
  }
  $('#st-guide').addEventListener('click', () => openPhotoGuide());
  $('#st-trade-guide').addEventListener('click', () => $('#st-trade-guide-dialog').showModal());
  $('#st-trade-guide-close').addEventListener('click', () => $('#st-trade-guide-dialog').close());
  $('#st-about').addEventListener('click', () => { location.href = './?about=1'; });
  $('#st-drive').addEventListener('click', () => {
    if (hasPhotoDrive()) toast('Google Driveに接続済みです。');
    else showPhotoDrivePrompt();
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
      const d = await api('api/holdings.php?action=list');
      const holdings = d.holdings || [];
      if (!holdings.length) {
        toast('書き出せる所持記録がありません。写真を登録してからお試しください。', 'error');
        return;
      }
      const includesPersonal = holdings.some(holding => holding.personal);
      const rows = [['メンバー', '種別', 'ポーズ', '枚数', ...(includesPersonal ? ['登録区分'] : [])]];
      for (const h of holdings) rows.push([h.member_name, h.kind_name, h.pose, String(h.quantity), ...(includesPersonal ? [h.personal ? '手入力' : 'カタログ'] : [])]);
      const csv = '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sakura-photo-holdings-${ymd()}.csv`;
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
