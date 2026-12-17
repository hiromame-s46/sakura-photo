'use strict';

// Each registration has one durable receipt ID. Keep large blobs out of status scans.
const photoUploads = (() => {
  const prefix = uid => 'photo-job:' + uid + ':';
  const blobKey = (key, index) => 'blob:' + key + '/' + index;
  const jobs = uid => idbTx('readonly', store =>
    store.getAll(IDBKeyRange.bound(prefix(uid), prefix(uid) + '\uffff')));
  const available = () => Boolean(navigator.locks && globalThis.indexedDB);
  const changed = () => window.dispatchEvent(new Event('photo-upload-change'));
  // saved: the quantity is already on the server, so the job only attaches images.
  async function enqueue(uid, payload, files, draftKey, kind, saved = false) {
    if (!uid || uid !== state.user?.id) throw new Error('アカウントを確認してください。');
    payload.operation_id ||= uuid();
    const key = prefix(uid) + payload.operation_id;
    // v2 saves the quantity first, then attaches each image with its own receipt ID.
    const job = { v: 2, key, payload, created: Date.now(), sent: 0, total: files.length,
      saved: saved || payload.action === 'attach', label: files[0].name,
      files: files.map(({ index, name, uploaded }) => ({ index, name, op: uuid(), uploaded: Boolean(uploaded) })) };
    await idbTx('readwrite', store => {
      files.forEach(({ blob }, i) => { if (blob) store.put(blob, blobKey(key, i)); });
      store.add(job, key);
      if (!draftKey) return;
      const read = store.get(draftKey);
      read.onsuccess = () => {
        if (read.result && (!kind || read.result.kind === kind)) store.delete(draftKey);
      };
    });
    changed();
    refreshDraftDot();
    resume();
  }
  const delays = [5000, 15000, 45000];
  const running = new Map();
  const timers = new Map();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('photo-upload-cancel') : null;
  function stop(key) {
    clearTimeout(timers.get(key));
    timers.delete(key);
    running.get(key)?.abort();
    changed();
  }
  if (channel) channel.onmessage = event => stop(event.data);
  // Jobs from the previous version sent every image before one combined registration.
  const legacyCommit = job => job.v !== 2 && (job.committing || job.sent === job.total);

  // The worker holds the account lock during fetch. Cancellation must not wait
  // for it. Serialize the cancel/save decision in IndexedDB instead.
  async function updatePending(key, update) {
    let applied = false;
    await idbTx('readwrite', store => {
      const read = store.get(key);
      read.onsuccess = () => {
        const current = read.result;
        if (current && !current.done) applied = update(store, current);
      };
    });
    return applied;
  }
  function finish(store, job, cancelled) {
    const { key, created, label, total, sent, v } = job;
    store.put({ key, created, label, total, sent, v, saved: job.saved, done: Date.now(), cancelled }, key);
    job.files.forEach((_, i) => store.delete(blobKey(key, i)));
    return true;
  }
  // Cancelling stops only the images. An unsaved quantity is still registered.
  async function cancel(uid, key) {
    if (state.user?.id !== uid || !key.startsWith(prefix(uid))) return false;
    let saved = false, legacy = false;
    const applied = await updatePending(key, (store, job) => {
      if (job.imagesCancelled || job.legacyCancel) return false;
      // The combined request may already be on the server. The worker asks the
      // server to block it, then saves only the quantity under a new receipt ID.
      if (legacyCommit(job)) {
        legacy = true;
        Object.assign(job, { legacyCancel: true, error: '', retryAt: 0 });
        store.put(job, key);
        return true;
      }
      saved = job.saved || job.payload.action === 'attach';
      job.imagesCancelled = true;
      if (saved) return finish(store, job, true);
      job.files.forEach((_, i) => store.delete(blobKey(key, i)));
      store.put(job, key);
      return true;
    });
    if (applied && (saved || legacy)) {
      stop(key);
      channel?.postMessage(key);
    }
    if (applied && legacy) resume(key);
    changed();
    return applied;
  }
  // Remove one registration from this device. A request already on the way may still finish on the server.
  async function remove(uid, key) {
    if (state.user?.id !== uid || !key.startsWith(prefix(uid))) return false;
    stop(key);
    channel?.postMessage(key);
    let removed = false;
    await idbTx('readwrite', store => {
      const read = store.get(key);
      read.onsuccess = () => {
        if (!read.result) return;
        (read.result.files || []).forEach((_, i) => store.delete(blobKey(key, i)));
        store.delete(key);
        removed = true;
      };
    });
    changed();
    return removed;
  }
  // Clear finished and cancelled entries from the history.
  async function clearDone(uid) {
    if (state.user?.id !== uid) return 0;
    const done = (await jobs(uid)).filter(job => job.done);
    await idbTx('readwrite', store => done.forEach(job => store.delete(job.key)));
    changed();
    return done.length;
  }
  function schedule(uid, job) {
    clearTimeout(timers.get(job.key));
    timers.set(job.key, setTimeout(() => {
      timers.delete(job.key);
      if (uid === state.user?.id) resume();
    }, Math.max(0, job.retryAt - Date.now())));
  }
  function temporary(err) {
    return err.status >= 500 || [408, 425, 429].includes(err.status) ||
      ['TimeoutError', 'NetworkError', 'TypeError'].includes(err.name) ||
      ['offline', 'timeout', 'drive_unavailable', 'upload_failed', 'save_failed'].includes(err.message);
  }
  function quantityPayload(job) {
    const body = structuredClone(job.payload);
    const pending = item => {
      delete item.drive_file_id;
      delete item.replace_drive_file_id;
      item.image_pending = true;
    };
    if (body.items) job.files.forEach(file => pending(body.items[file.index]));
    else pending(body);
    return body;
  }
  function attachPayload(job, file) {
    const { payload } = job;
    const item = payload.items ? payload.items[file.index] : payload;
    if (payload.action === 'attach') return { action: 'attach', id: payload.id, drive_file_id: item.drive_file_id, operation_id: file.op };
    const body = { action: 'attach_pending', operation_id: file.op, drive_file_id: item.drive_file_id };
    if (item.replace_drive_file_id) body.replace_drive_file_id = item.replace_drive_file_id;
    if (payload.items) body.catalog_id = item.catalog_id;
    else Object.assign(body, { member_name: item.member_name, kind_name: item.kind_name, pose: item.pose, holding_id: payload.operation_id });
    return body;
  }
  async function send(uid, job) {
    const { key, payload } = job;
    job.retries ??= 0;
    const controller = new AbortController();
    running.set(key, controller);
    // Keep a cancellation made by another tab or the status page while this worker runs.
    const checkpoint = (sentIndex = -1) => updatePending(key, (store, current) => {
      if (current.legacyCancel && !job.legacyCancel && job.v !== 2) job.legacyCancel = true;
      if (current.imagesCancelled) {
        job.imagesCancelled = true;
        if (job.saved) {
          finish(store, job, true);
          return false;
        }
      }
      if (sentIndex >= 0) store.delete(blobKey(key, sentIndex));
      store.put(job, key);
      return true;
    });
    const request = async (path, body, multipart = false) => {
      if (state.user?.id !== uid) throw new Error('account_changed');
      const headers = { 'X-Photos-Account': String(uid) };
      if (multipart) headers['X-Photos-Drive-Upload'] = '1';
      else headers['Content-Type'] = 'application/json';
      return api(path, { method: 'POST', headers, signal: controller.signal, body: multipart ? body : JSON.stringify(body) });
    };
    try {
      job.error = '';
      job.retryAt = 0;
      job.started = true;
      if (!await checkpoint()) return;
      changed();
      if (legacyCommit(job)) {
        if (!job.legacyCancel) {
          job.committing = true;
          if (!await checkpoint()) return;
        }
        if (!job.legacyCancel) {
          const result = await request('api/holdings.php', payload).catch(err => {
            if (err.data?.error === 'upload_cancelled') return null;
            throw err;
          });
          if (result) {
            if (!result.ok) throw new Error('save_failed');
            await idbTx('readwrite', store => { finish(store, job, false); });
            if (state.user?.id === uid) toast('画像とコレクションを保存しました', 'success');
            return;
          }
          job.legacyCancel = true;
        }
        let blocked = true;
        if (payload.operation_id) {
          const result = await request('api/holdings.php', { action: 'cancel_upload', operation_id: payload.operation_id });
          if (!result.ok || typeof result.cancelled !== 'boolean') throw new Error('save_failed');
          blocked = result.cancelled;
        }
        if (!blocked || payload.action === 'attach') {
          await updatePending(key, (store, current) => finish(store, current, blocked));
          if (state.user?.id === uid) toast(blocked ? '画像の保存を取り消しました' : '取り消す前に登録が完了していました。画像も保存済みです。');
          return;
        }
        // The old receipt now blocks the combined request. Register the quantity alone under a new ID.
        payload.operation_id = uuid();
        Object.assign(job, { v: 2, saved: false, imagesCancelled: true, legacyCancel: false, committing: false, sent: 0 });
        await updatePending(key, store => {
          job.files.forEach((_, i) => store.delete(blobKey(key, i)));
          store.put(job, key);
          return true;
        });
        changed();
      }
      if (job.v !== 2) {
        job.files.forEach((file, i) => Object.assign(file, { op: uuid(), uploaded: i < job.sent }));
        Object.assign(job, { v: 2, sent: 0, saved: payload.action === 'attach' });
      }
      if (!job.saved) {
        if (!(await request('api/holdings.php', quantityPayload(job))).ok) throw new Error('save_failed');
        job.saved = true;
        job.retries = 0;
        if (!await checkpoint()) return;
        if (state.user?.id === uid) toast('所持枚数を登録しました', 'success');
        changed();
      }
      while (job.sent < job.total) {
        const file = job.files[job.sent];
        const item = payload.items ? payload.items[file.index] : payload;
        if (!file.uploaded) {
          if (!item.drive_file_id) {
            const { id } = await request(driveEndpoint + 'reserve', {});
            if (!id) throw new Error('drive_required');
            item.drive_file_id = id;
            if (!await checkpoint()) return;
          }
          const blob = await idbGet(blobKey(key, job.sent));
          if (!blob) {
            if (!await checkpoint()) return;
            throw new Error('この画像の端末データが見つかりません。画像の保存を取り消してください。');
          }
          const body = new FormData();
          body.set('id', item.drive_file_id);
          body.set('filename', file.name);
          body.set('image', blob, 'photo');
          if (!(await request(driveEndpoint + 'upload', body, true)).ok) throw new Error('upload_failed');
          file.uploaded = true;
          if (!await checkpoint()) return;
        }
        // The pose already has an image. Keeping it matches the original registration rule.
        const attached = await request('api/holdings.php', attachPayload(job, file)).catch(err => {
          if (err.data?.error === 'pose_image_exists') return { ok: true };
          throw err;
        });
        if (!attached.ok) throw new Error('save_failed');
        job.sent++;
        job.retries = 0;
        if (!await checkpoint(job.sent - 1)) return;
        changed();
      }
      await updatePending(key, (store, current) => finish(store, job, Boolean(current.imagesCancelled)));
      if (state.user?.id === uid) toast('画像を保存しました', 'success');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err.data?.error === 'upload_cancelled') {
        await updatePending(key, (store, current) => finish(store, current, true));
        return;
      }
      job.error = err.message === 'drive_required' ? '設定でGoogle Driveに再接続してください。' : friendlyError(err);
      if (temporary(err) && job.retries < delays.length) {
        job.retryAt = Date.now() + delays[job.retries++];
      }
      if (!await checkpoint()) return;
      if (job.retryAt) schedule(uid, job);
      else if (state.user?.id === uid) toast(job.saved ? '画像の保存を中断しました。所持枚数は登録済みです。' : '保存を中断しました。設定の「画像の保存状況」を確認してください。', 'error');
    } finally {
      running.delete(key);
      changed();
    }
  }
  function resume(retry) {
    const uid = state.user?.id;
    if (!uid || !available() || navigator.onLine === false) return;
    navigator.locks.request(prefix(uid), async () => {
      for (const job of (await jobs(uid)).sort((a,b) => a.created - b.created)) {
        if (state.user?.id !== uid || navigator.onLine === false) break;
        if (job.done) {
          if (job.done < Date.now() - 86400000) await idbDelete(job.key);
          continue;
        }
        if (retry === job.key) job.retries = 0;
        else if (job.retryAt) {
          if (job.retryAt > Date.now() && retry !== true) { schedule(uid, job); continue; }
        } else if (job.error && job.retries !== undefined) continue;
        clearTimeout(timers.get(job.key));
        timers.delete(job.key);
        await send(uid, job);
      }
    }).catch(() => toast('端末の保存状況を確認できませんでした。', 'error'));
  }
  window.addEventListener('online', () => resume(true));
  window.addEventListener('pageshow', () => resume());
  function mount(view) {
    const root = view.$('#view-settings');
    root.classList.add('upload-page');
    root.innerHTML = `<a href="settings" class="ax-backlink"><i data-lucide="chevron-left"></i>設定</a>
      <div class="page-heading"><h1>画像の保存状況</h1></div>
      <p class="upload-guide">ほかの画面に移っても保存は続きます。ブラウザを閉じた場合は、次に開くと再開します。</p>
      <div class="upload-list"></div>
      <div class="upload-clear-row hidden"><button type="button" class="btn upload-clear">完了した履歴を消去</button></div>
      <div class="upload-links"><a class="btn primary" href="home">コレクションを見る</a><a class="btn" href="add">続けて追加</a></div>
      <p class="upload-guide">保存が終わるまで、この端末のブラウザデータを消さないでください。完了・取り消しの履歴は24時間表示します。</p>`;
    // 画面のアイコン置き換えは mount の前に済んでいるため、差し込んだ分はここで描く
    if (window.lucide) lucide.createIcons();
    const list = root.querySelector('.upload-list');
    const uid = state.user.id;
    const format = new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    function card(row) {
      const block = document.createElement('section');
      block.className = 'upload-card';
      const waiting = !row.done && navigator.onLine === false;
      const legacy = !row.done && legacyCommit(row);
      const saved = row.saved || row.payload?.action === 'attach';
      const status = row.cancelled ? (row.v === 2 ? '画像を取り消し' : '取り消し済み') : row.done ? '保存完了' :
        waiting ? '接続待ち' : row.retryAt ? '再試行待ち' : row.error ? '保存を中断' :
        row.legacyCancel ? '取り消し中' : legacy ? '登録中' :
        !saved ? (row.started || row.imagesCancelled ? '所持枚数を登録中' : '送信待ち') : '画像を保存中';
      block.dataset.phase = row.cancelled ? 'cancelled' : row.done ? 'done' : row.error ? 'error' : 'active';
      block.innerHTML = `<div class="upload-meta"><strong role="status"></strong><time></time></div>
        <h2></h2><div class="upload-count"></div>`;
      block.querySelector('strong').textContent = status;
      block.querySelector('time').textContent = format.format(row.created);
      block.querySelector('h2').textContent = row.label.replaceAll('_', ' ・ ') + (row.total > 1 ? ' ほか' + (row.total - 1) + '枚' : '');
      const count = block.querySelector('.upload-count');
      if (row.v !== 2) {
        count.textContent = row.done && !row.cancelled ? row.total + '枚を保存しました' : row.sent + ' / ' + row.total + ' 枚を送信済み';
      } else if (row.done) {
        count.textContent = row.cancelled ? '所持枚数は登録済み・画像は' + row.sent + '枚を保存' : '所持枚数と画像' + row.total + '枚を保存しました';
      } else {
        count.textContent = (saved ? '所持枚数：登録済み' : '所持枚数：登録待ち') + '　画像 ' + row.sent + ' / ' + row.total + ' 枚';
      }
      if (!row.done) {
        const progress = document.createElement('progress');
        progress.max = row.total;
        progress.value = row.sent;
        progress.setAttribute('aria-label', '画像の保存状況');
        block.append(progress);
        if (row.error || waiting) {
          const note = document.createElement('p');
          if (waiting) note.textContent = '通信が戻ると、保留中の送信を再開します。';
          else if (row.retryAt) {
            note.dataset.retry = row.retryAt;
            note.dataset.attempt = row.retries;
          } else note.textContent = row.error;
          block.append(note);
        }
        const notice = row.legacyCancel ? '画像の保存を取り消しています。所持枚数は登録します。' :
          legacy ? '以前の版で送信した登録です。取り消すと画像の保存だけを取り消し、所持枚数は登録します。' :
          row.imagesCancelled ? '画像の保存は取り消しました。所持枚数の登録が終わると完了します。' : '';
        if (notice) {
          const note = document.createElement('p');
          note.textContent = notice;
          block.append(note);
        }
        const actions = document.createElement('div');
        actions.className = 'upload-actions';
        if (row.error && !waiting) {
          const retry = document.createElement('button');
          retry.className = 'btn primary';
          retry.textContent = row.retryAt ? '今すぐ再試行' : '再試行';
          retry.onclick = () => { retry.disabled = true; resume(row.key); };
          actions.append(retry);
        }
        // Stopped registrations can be deleted from this device.
        if (row.error && !row.retryAt && !waiting) {
          const remover = document.createElement('button');
          remover.className = 'btn upload-cancel';
          remover.textContent = '削除';
          remover.onclick = async () => {
            const ok = await confirmDialog(saved
              ? 'この登録を削除しますか？ 所持枚数は登録済みのまま残ります。まだ保存していない画像は保存されません。'
              : 'この登録を削除しますか？ 所持枚数もまだ登録されていないため、削除すると所持枚数と画像の両方が保存されません。', {
              okLabel: '削除', cancelLabel: '戻る', danger: true,
            });
            if (!ok || !view.active()) return;
            remover.disabled = true;
            try {
              if (await remove(uid, row.key)) toast('削除しました');
            } catch {
              toast('削除できませんでした。もう一度お試しください。', 'error');
              remover.disabled = false;
            }
          };
          actions.append(remover);
        }
        if (!row.legacyCancel && !row.imagesCancelled) {
          const button = document.createElement('button');
          button.className = 'btn upload-cancel';
          button.textContent = '画像の保存を取り消す';
          button.onclick = async () => {
            const ok = await confirmDialog('画像の保存を取り消しますか？ 所持枚数の登録は取り消されません。保存済みの画像はそのまま残ります。', {
              okLabel: '画像の保存を取り消す', cancelLabel: '戻る', danger: true,
            });
            if (!ok || !view.active()) return;
            button.disabled = true;
            try {
              if (!await cancel(uid, row.key)) toast('保存が完了したため取り消せませんでした。');
              else if (legacy) toast('取り消しを受け付けました。登録状況を確認しています。');
              else if (!saved) toast('画像の保存を取り消しました。所持枚数は登録を続けます。');
            } catch {
              toast('取り消せませんでした。もう一度お試しください。', 'error');
              button.disabled = false;
            }
          };
          actions.append(button);
        }
        if (actions.childElementCount) block.append(actions);
      }
      return block;
    }
    let last, generation = 0;
    function countdown() {
      for (const note of list.querySelectorAll('[data-retry]')) {
        const seconds = Math.ceil((Number(note.dataset.retry) - Date.now()) / 1000);
        const message = seconds > 0 ? seconds + '秒後に自動で再試行します（' + note.dataset.attempt + '/' + delays.length + '）' : '再試行の順番を待っています。';
        if (note.textContent !== message) note.textContent = message;
      }
    }
    async function render() {
      const version = ++generation;
      try {
        const rows = (await jobs(uid)).filter(row => !row.done || row.done > Date.now() - 86400000)
          .sort((a,b) => Number(!!a.done) - Number(!!b.done) || b.created - a.created);
        const snapshot = JSON.stringify([navigator.onLine, rows.map(({payload, files, ...summary}) => summary)]);
        if (version !== generation || last === snapshot || !view.active()) return;
        last = snapshot;
        list.replaceChildren(...rows.map(card));
        if (!rows.length) list.textContent = 'この端末には保存中の画像も最近の履歴もありません。';
        root.querySelector('.upload-clear-row').classList.toggle('hidden', !rows.some(row => row.done));
        countdown();
      } catch { list.textContent = '端末の保存状況を読み込めませんでした。'; last = null; }
    }
    const clear = root.querySelector('.upload-clear');
    clear.onclick = async () => {
      clear.disabled = true;
      try {
        const count = await clearDone(uid);
        if (count) toast(count + '件の履歴を消去しました');
      } catch { toast('履歴を消去できませんでした。', 'error'); }
      finally { clear.disabled = false; }
    };
    for (const event of ['photo-upload-change', 'online', 'offline']) window.addEventListener(event, render, { signal: view.signal });
    const timer = setInterval(render, 3000);
    const clock = setInterval(countdown, 1000);
    view.signal.addEventListener('abort', () => { clearInterval(timer); clearInterval(clock); }, { once: true });
    return render();
  }
  // Body for attaching one image to a quantity that is already saved.
  const attachBody = (payload, index) => attachPayload({ payload }, { index, op: uuid() });
  return { available, enqueue, resume, mount, cancel, remove, clearDone, attachBody };
})();
