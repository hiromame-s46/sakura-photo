const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// A small server: receipts make replays idempotent, `fail` injects one failure per call.
function fixture() {
  const db = new Map([['draft', { kind: 'manual' }]]);
  const store = {
    put: (value, key) => db.set(key, structuredClone(value)),
    add: (value, key) => store.put(value, key),
    delete: key => db.delete(key),
    get(key) {
      const req = { result: db.get(key) };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
    getAll: ([lo, hi]) => ({ result: [...db].filter(([key]) => lo <= key && key <= hi).map(([,v]) => structuredClone(v)) }),
  };
  let finished;
  const calls = [], receipts = new Map(), fail = [];
  let reservations = 0, ids = 0;
  let now = 100000000;
  const timers = new Map();
  const server = async (path, { headers, body }) => {
    assert.equal(headers['X-Photos-Account'], '7');
    const data = body instanceof FormData ? { id: body.get('id') } : JSON.parse(body);
    calls.push({ path, data });
    const failure = fail.shift();
    if (failure === 'before') throw Error('offline');
    if (path === 'drive/reserve') return { id: 'file' + ++reservations };
    if (path === 'drive/upload') {
      if (failure === 'after') throw Error('timeout');
      return { ok: true };
    }
    if (data.action === 'cancel_upload') {
      if (!receipts.has(data.operation_id)) receipts.set(data.operation_id, 'cancelled');
      return { ok: true, cancelled: receipts.get(data.operation_id) === 'cancelled' };
    }
    if (receipts.get(data.operation_id) === 'cancelled') {
      throw Object.assign(Error('upload_cancelled'), { status: 409, data: { error: 'upload_cancelled' } });
    }
    if (data.operation_id && receipts.has(data.operation_id)) return { ok: true };
    receipts.set(data.operation_id, data);
    if (failure === 'after') throw Error('timeout');
    return { ok: true };
  };
  const context = {
    AbortController, Date: { now: () => now }, structuredClone, uuid: () => 'op' + ++ids,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    window: new EventTarget(), Event, FormData, indexedDB: {}, state: { user: { id: 7 } },
    navigator: { locks: { request(key, fn) { return finished = fn(); } } },
    idbTx: async (_, fn) => fn(store)?.result, idbSet: (key, value) => store.put(value, key),
    idbGet: key => db.get(key), IDBKeyRange: { bound: (...args) => args },
    toast() {}, refreshDraftDot() {}, friendlyError: e => e.message, driveEndpoint: 'drive/',
    api: (...args) => server(...args),
  };
  const queue = vm.runInNewContext(fs.readFileSync(require.resolve('../assets/uploads.js'), 'utf8') + '\nphotoUploads', context);
  const key = 'photo-job:7:test';
  const blob = 'blob:' + key + '/0';
  const item = { catalog_id: 3, quantity: 2, replace_drive_file_id: 'old' };
  const start = (payload = { action: 'add', operation_id: 'test', items: [item, { catalog_id: 4, quantity: 1 }] }) =>
    queue.enqueue(7, payload, [{ index: 0, name: '写真', blob: new Blob(['image']) }], 'draft', 'manual');
  const tick = async ms => {
    const [fn, delay] = timers.entries().next().value;
    assert.equal(delay, ms);
    now += ms;
    timers.delete(fn);
    fn();
    await finished;
  };
  const paths = () => calls.map(call => call.data.action || call.path);
  return { start, key, blob, db, server, receipts, fail, calls, paths, context, queue, timers, tick, wait: () => finished };
}

test('所持枚数を画像なしで先に登録し、その後に画像を送って紐づける', async () => {
  const f = fixture();
  await f.start();
  await f.wait();
  assert.deepEqual(f.paths(), ['add', 'drive/reserve', 'drive/upload', 'attach_pending']);
  assert.deepEqual(f.calls[0].data.items, [
    { catalog_id: 3, quantity: 2, image_pending: true }, { catalog_id: 4, quantity: 1 },
  ]);
  assert.deepEqual(f.calls[3].data, {
    action: 'attach_pending', operation_id: 'op1', drive_file_id: 'file1', replace_drive_file_id: 'old', catalog_id: 3,
  });
  assert.equal(f.db.has('draft'), false);
  assert.equal(f.db.has(f.blob), false);
  assert.ok(f.db.get(f.key).done);
  assert.equal(f.db.get(f.key).cancelled, false);
  assert.equal(f.db.get(f.key).saved, true);
});

test('画像の送信に失敗しても所持枚数は登録済みで、応答が失われた処理は同じIDで再開する', async () => {
  const f = fixture();
  f.fail.push('after', undefined, undefined, 'before');
  await f.start();
  await f.wait();
  assert.equal(f.db.get(f.key).error, 'timeout');
  assert.notEqual(f.db.get(f.key).saved, true);
  await f.tick(5000);
  assert.equal(f.db.get(f.key).saved, true);
  assert.equal(f.db.get(f.key).error, 'offline');
  assert.ok(f.db.has(f.blob));
  f.context.state.user.id = 8;
  f.queue.resume(true);
  await f.wait();
  f.context.state.user.id = 7;
  f.queue.resume(true);
  await f.wait();
  assert.deepEqual(f.paths(), ['add', 'add', 'drive/reserve', 'drive/upload', 'drive/upload', 'attach_pending']);
  assert.deepEqual(f.calls[0].data, f.calls[1].data);
  assert.ok(f.db.get(f.key).done);
});

test('一時的なエラーは5・15・45秒後に再試行し、上限後は手動で再開する', async () => {
  const f = fixture();
  let count = 0;
  f.context.api = async () => { count++; throw Object.assign(Error('drive_unavailable'), { status: 503 }); };
  await f.start();
  await f.wait();
  for (const delay of [5000, 15000, 45000]) await f.tick(delay);
  assert.equal(count, 4);
  assert.equal(f.timers.size, 0);
  f.queue.resume(true);
  await f.wait();
  assert.equal(count, 4);
  f.queue.resume(f.key);
  await f.wait();
  assert.equal(count, 5);
});

test('画像の送信中に取り消すと通信を止める。所持枚数の登録は残る', async () => {
  const f = fixture();
  const ready = Promise.withResolvers();
  const upload = Promise.withResolvers();
  f.context.api = async (path, options) => {
    if (path !== 'drive/upload') return f.server(path, options);
    ready.resolve(options.signal);
    return upload.promise;
  };
  await f.start();
  const signal = await ready.promise;
  assert.equal(await f.queue.cancel(8, f.key), false);
  assert.equal(await f.queue.cancel(7, f.key), true);
  assert.ok(signal.aborted);
  upload.resolve({ ok: true });
  await f.wait();
  f.queue.resume(true);
  await f.wait();
  assert.equal(f.db.has(f.blob), false);
  assert.equal(f.db.get(f.key).cancelled, true);
  assert.equal(f.db.get(f.key).saved, true);
  assert.ok(f.receipts.has('test'));
  assert.equal(f.paths().includes('attach_pending'), false);
  assert.equal(f.timers.size, 0);
});

test('所持枚数の登録前に取り消しても、所持枚数は登録して画像だけ送らない', async () => {
  const f = fixture();
  f.context.navigator.onLine = false;
  await f.start();
  assert.equal(await f.queue.cancel(7, f.key), true);
  assert.equal(await f.queue.cancel(7, f.key), false);
  assert.equal(f.db.has(f.blob), false);
  assert.equal(f.db.get(f.key).done, undefined);
  f.context.navigator.onLine = true;
  f.queue.resume(true);
  await f.wait();
  assert.deepEqual(f.paths(), ['add']);
  assert.equal(f.db.get(f.key).cancelled, true);
  assert.equal(f.db.get(f.key).saved, true);
});

test('所持枚数の登録が再試行待ちの間に取り消しても、所持枚数は再試行で登録する', async () => {
  const f = fixture();
  f.fail.push('before');
  await f.start();
  await f.wait();
  assert.equal(await f.queue.cancel(7, f.key), true);
  assert.equal(f.timers.size, 1);
  await f.tick(5000);
  assert.deepEqual(f.paths(), ['add', 'add']);
  assert.ok(f.receipts.has('test'));
  assert.equal(f.db.get(f.key).cancelled, true);
});

test('個人登録は画像なしで登録し、作成した記録に画像を紐づける', async () => {
  const f = fixture();
  await f.start({ action: 'add_personal', operation_id: 'test', member_name: 'A', kind_name: 'B', pose: 'C', quantity: 1 });
  await f.wait();
  assert.equal(f.calls[0].data.image_pending, true);
  assert.deepEqual(f.calls[3].data, {
    action: 'attach_pending', operation_id: 'op1', drive_file_id: 'file1',
    member_name: 'A', kind_name: 'B', pose: 'C', holding_id: 'test',
  });
});

test('すでに画像があるポーズは登録済みとして完了する', async () => {
  const f = fixture();
  f.context.api = async (path, options) => {
    if (path === 'api/holdings.php' && JSON.parse(options.body).action === 'attach_pending') {
      throw Object.assign(Error('pose_image_exists'), { status: 409, data: { error: 'pose_image_exists' } });
    }
    return f.server(path, options);
  };
  await f.start();
  await f.wait();
  assert.equal(f.db.get(f.key).cancelled, false);
  assert.ok(f.db.get(f.key).done);
});

test('旧版の途中の登録は所持枚数を先に登録し、送信済みの画像は再送しない', async () => {
  const f = fixture();
  const key = 'photo-job:7:old';
  f.db.set(key, { key, created: 1, sent: 1, total: 2, label: '旧', started: true,
    payload: { action: 'add', operation_id: 'old', items: [{ catalog_id: 1, quantity: 1, drive_file_id: 'done' }, { catalog_id: 2, quantity: 1 }] },
    files: [{ index: 0, name: 'a' }, { index: 1, name: 'b' }] });
  f.db.set('blob:' + key + '/1', new Blob(['b']));
  f.queue.resume(true);
  await f.wait();
  assert.deepEqual(f.paths(), ['add', 'attach_pending', 'drive/reserve', 'drive/upload', 'attach_pending']);
  assert.deepEqual(f.calls[0].data.items, [
    { catalog_id: 1, quantity: 1, image_pending: true }, { catalog_id: 2, quantity: 1, image_pending: true },
  ]);
  assert.equal(f.calls[1].data.drive_file_id, 'done');
  assert.ok(f.db.get(key).done);
});

function legacyJob(f, extra = {}) {
  const key = 'photo-job:7:old';
  const payload = { action: 'add', operation_id: 'old', items: [{ catalog_id: 1, quantity: 1, drive_file_id: 'done' }, { catalog_id: 2, quantity: 1 }] };
  f.db.set(key, { key, created: 1, sent: 1, total: 1, label: '旧', committing: true, error: 'timeout', retryAt: 1,
    payload, files: [{ index: 0, name: 'a' }], ...extra });
  f.db.set('blob:' + key + '/0', new Blob(['a']));
  return { key, payload };
}

test('旧版で全画像を送信済みの登録は同じIDで再送して完了する', async () => {
  const f = fixture();
  const { key, payload } = legacyJob(f);
  f.queue.resume(true);
  await f.wait();
  assert.deepEqual(f.calls.map(call => call.data), [payload]);
  assert.ok(f.db.get(key).done);
  assert.equal(f.db.get(key).cancelled, false);
});

test('旧版の登録を取り消すと、まとめた登録を止めて所持枚数だけを新しいIDで登録する', async () => {
  const f = fixture();
  const { key } = legacyJob(f);
  assert.equal(await f.queue.cancel(7, key), true);
  assert.equal(await f.queue.cancel(7, key), false);
  await f.wait();
  assert.deepEqual(f.paths(), ['cancel_upload', 'add']);
  assert.equal(f.receipts.get('old'), 'cancelled');
  assert.equal(f.calls[1].data.operation_id, 'op1');
  assert.deepEqual(f.calls[1].data.items, [
    { catalog_id: 1, quantity: 1, image_pending: true }, { catalog_id: 2, quantity: 1 },
  ]);
  assert.equal(f.db.has('blob:' + key + '/0'), false);
  assert.equal(f.db.get(key).cancelled, true);
  assert.equal(f.db.get(key).saved, true);
});

test('旧版の登録が取り消し前に完了していた場合は、完了として扱い二重に登録しない', async () => {
  const f = fixture();
  const { key, payload } = legacyJob(f);
  f.receipts.set('old', payload);
  assert.equal(await f.queue.cancel(7, key), true);
  await f.wait();
  assert.deepEqual(f.paths(), ['cancel_upload']);
  assert.equal(f.db.get(key).cancelled, false);
  assert.ok(f.db.get(key).done);
});

test('旧版の登録を送信中に取り消すと通信を止め、サーバーで確認してから所持枚数だけを登録する', async () => {
  const f = fixture();
  const { key } = legacyJob(f, { error: '', retryAt: 0 });
  const ready = Promise.withResolvers();
  const late = Promise.withResolvers();
  f.context.api = async (path, options) => {
    if (JSON.parse(options.body).action === 'add' && !ready.settled) {
      ready.settled = true;
      ready.resolve(options.signal);
      options.signal.addEventListener('abort', () => late.reject(Object.assign(Error('aborted'), { name: 'AbortError' })));
      return late.promise;
    }
    return f.server(path, options);
  };
  f.queue.resume();
  const signal = await ready.promise;
  const first = f.wait();
  assert.equal(await f.queue.cancel(7, key), true);
  assert.ok(signal.aborted);
  await first;
  await f.wait();
  assert.deepEqual(f.paths(), ['cancel_upload', 'add']);
  assert.equal(f.db.get(key).cancelled, true);
  assert.equal(f.db.get(key).saved, true);
});

test('旧版の登録がサーバーで取り消し済みなら、所持枚数だけを登録する', async () => {
  const f = fixture();
  const { key } = legacyJob(f);
  f.receipts.set('old', 'cancelled');
  f.queue.resume(true);
  await f.wait();
  assert.deepEqual(f.paths(), ['add', 'cancel_upload', 'add']);
  assert.equal(f.db.get(key).saved, true);
  assert.equal(f.db.get(key).cancelled, true);
});

test('所持枚数を画面で先に登録した後は、画像だけを送って紐づける', async () => {
  const f = fixture();
  const payload = { action: 'add', operation_id: 'test', items: [
    { catalog_id: 3, quantity: 2 }, { catalog_id: 4, quantity: 1, drive_file_id: 'kept' },
  ] };
  await f.queue.enqueue(7, payload, [
    { index: 0, name: '写真', blob: new Blob(['image']) },
    { index: 1, name: '送信済み', blob: null, uploaded: true },
  ], null, 'photos', true);
  await f.wait();
  assert.deepEqual(f.paths(), ['drive/reserve', 'drive/upload', 'attach_pending', 'attach_pending']);
  assert.equal(f.calls[2].data.drive_file_id, 'file1');
  assert.equal(f.calls[3].data.drive_file_id, 'kept');
  assert.equal(f.db.has('draft'), true);
  assert.ok(f.db.get(f.key).done);
  assert.equal(f.db.get(f.key).cancelled, false);
});

test('画像の紐づけ用の送信内容を作る', () => {
  const f = fixture();
  const body = f.queue.attachBody({ action: 'add_personal', operation_id: 'h1', member_name: 'A', kind_name: 'B', pose: 'C', drive_file_id: 'f' }, 0);
  assert.deepEqual({ ...body }, { action: 'attach_pending', operation_id: 'op1', drive_file_id: 'f', member_name: 'A', kind_name: 'B', pose: 'C', holding_id: 'h1' });
});

test('止まった登録を削除し、完了した履歴を消去できる', async () => {
  const f = fixture();
  f.context.api = async () => { throw Object.assign(Error('server_error'), { status: 400 }); };
  await f.start();
  await f.wait();
  assert.equal(f.db.get(f.key).error, 'server_error');
  assert.equal(await f.queue.remove(7, f.key), true);
  assert.equal(f.db.has(f.key), false);
  assert.equal(f.db.has(f.blob), false);
  f.db.set('photo-job:7:a', { key: 'photo-job:7:a', done: 1 });
  f.db.set('photo-job:7:b', { key: 'photo-job:7:b', created: 1 });
  assert.equal(await f.queue.clearDone(7), 1);
  assert.equal(f.db.has('photo-job:7:a'), false);
  assert.equal(f.db.has('photo-job:7:b'), true);
});
