'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

async function withCatalog(run) {
  const root = mkdtempSync(join(tmpdir(), 'sakura-collection-'));
  const photos = join(root, 'photos');
  const setup = args => {
    const run = spawnSync('php', args, { encoding: 'utf8' });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, run.stderr);
  };
  try {
    mkdirSync(join(photos, '.data'), { recursive: true });
    for (const dir of ['api', 'tools']) cpSync(join(__dirname, '..', dir), join(photos, dir), { recursive: true });
    writeFileSync(join(photos, '.data', '.env'), 'PHOTOS_DEV_AUTH=1\nFORM_ADMIN_EMAIL=admin@example.com\n');
    const catalog = join(root, 'catalog.json');
    writeFileSync(catalog, JSON.stringify(['ヨリ', 'チュウ', '座り'].map((pose, index) => ({
      member_id: 1, member_name: '検証メンバー', generation: 3, kind_id: 1, kind_name: '検証衣装',
      catalog_id: index + 1, pose_name: pose,
    }))));
    setup([join(photos, 'tools/setup.php'), catalog]);

    function request(path, { query = '', cookie = '', body, contentType = 'application/json', site = 'same-origin', ip = '127.0.0.1' } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? '' : Buffer.isBuffer(body) ? body : JSON.stringify(body);
        const proc = spawn('php-cgi', ['-d', 'cgi.force_redirect=0', '-d', 'session.save_path=' + root], {
          env: {
            ...process.env, REDIRECT_STATUS: '200', SCRIPT_FILENAME: join(photos, 'api', path + '.php'),
            REQUEST_METHOD: payload ? 'POST' : 'GET', QUERY_STRING: query, HTTP_COOKIE: cookie,
            CONTENT_TYPE: contentType, CONTENT_LENGTH: String(Buffer.byteLength(payload)),
            HTTP_SEC_FETCH_SITE: site, REMOTE_ADDR: ip,
          },
        });
        let output = '';
        let error = '';
        proc.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
        proc.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
        proc.on('error', reject);
        proc.on('close', code => {
          try {
            assert.equal(code, 0, error);
            const [headers, ...content] = output.split(/\r?\n\r?\n/);
            const status = Number(headers.match(/^Status: (\d+)/mi)?.[1] || 200);
            resolve({ status, headers, data: JSON.parse(content.join('\n\n')) });
          } catch (failure) { reject(failure); }
        });
        proc.stdin.end(payload);
      });
    }

    await run({ photos, root, request, setup });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('collection retries, CSV restore, and trade link access', () => withCatalog(
  async ({ photos, root, request, setup }) => {
    // The Drive references here represent files already validated by the API.
    setup(['-r', `
      require $argv[1] . '/api/bootstrap.php';
      require $argv[1] . '/api/holdings-write.php';
      require $argv[1] . '/api/personal-holdings.php';
      $pdo = db();
      $pdo->beginTransaction();
      lock_collection($pdo, 99);
      apply_collection_items($pdo, 99, [
        ['catalog_id' => 1, 'quantity' => 2, 'drive_file_id' => 'first'],
        ['catalog_id' => 1, 'quantity' => 3, 'drive_file_id' => 'next'],
      ], ['first' => 'drive:first', 'next' => 'drive:next']);
      $catalog = $pdo->query('SELECT quantity, vault_image_id FROM holdings WHERE user_id = 99')->fetchAll();
      if (count($catalog) !== 1 || (int)$catalog[0]['quantity'] !== 5 || $catalog[0]['vault_image_id'] !== 'drive:first') exit(1);
      $labels = ['member_name' => '個人', 'kind_name' => '衣装', 'pose' => 'ヨリ'];
      insert_personal_holding($pdo, 99, 'first', $labels, 2, 'drive:first');
      insert_personal_holding($pdo, 99, 'next', $labels, 3, 'drive:next');
      $personal = personal_holdings($pdo, 99);
      if (count($personal) !== 1 || (int)$personal[0]['quantity'] !== 5 || $personal[0]['vault_image_id'] !== 'drive:first') exit(1);
      $replace = collection_items($pdo, [
        ['catalog_id' => 1, 'quantity' => 2, 'drive_file_id' => 'new', 'replace_drive_file_id' => 'first'],
      ]);
      apply_collection_items($pdo, 99, $replace, ['new' => 'drive:new']);
      $after = $pdo->query('SELECT quantity, vault_image_id FROM holdings WHERE user_id = 99')->fetchAll();
      if (count($after) !== 1 || (int)$after[0]['quantity'] !== 7 || $after[0]['vault_image_id'] !== 'drive:new') exit(1);
      if (!replace_pose_image($pdo, 99, $labels, 'first', 'drive:newPersonal', 1, null)) exit(1);
      $personal = personal_holdings($pdo, 99);
      if ((int)$personal[0]['quantity'] !== 6 || $personal[0]['vault_image_id'] !== 'drive:newPersonal') exit(1);
      $catalogLabels = ['member_name' => '検証メンバー', 'kind_name' => '検証衣装', 'pose' => 'ヨリ'];
      insert_personal_holding($pdo, 99, 'manual-yori', $catalogLabels, 1, 'drive:duplicate-manual');
      $manualYori = $pdo->query("SELECT vault_image_id FROM personal_holdings WHERE id = 'manual-yori'")->fetchColumn();
      if ($manualYori !== null) exit(1);
      $manualLabels = ['member_name' => '検証メンバー', 'kind_name' => '検証衣装', 'pose' => 'チュウ'];
      insert_personal_holding($pdo, 99, 'manual-chu', $manualLabels, 1, 'drive:manual-first');
      apply_collection_items($pdo, 99, [
        ['catalog_id' => 2, 'quantity' => 3, 'drive_file_id' => 'catalog-next'],
      ], ['catalog-next' => 'drive:catalog-next']);
      $catalogChu = $pdo->query('SELECT quantity, vault_image_id FROM holdings WHERE user_id = 99 AND catalog_id = 2')->fetch();
      if ((int)$catalogChu['quantity'] !== 3 || $catalogChu['vault_image_id'] !== null) exit(1);
      // Quantities saved before their image join the existing pose row instead of adding a duplicate row.
      apply_collection_items($pdo, 99, collection_items($pdo, [
        ['catalog_id' => 1, 'quantity' => 4, 'image_pending' => true],
        ['catalog_id' => 2, 'quantity' => 1, 'image_pending' => true],
      ]));
      $rows = $pdo->query('SELECT catalog_id, quantity, vault_image_id FROM holdings WHERE user_id = 99 ORDER BY catalog_id')->fetchAll();
      if (count($rows) !== 2 || (int)$rows[0]['quantity'] !== 11 || $rows[0]['vault_image_id'] !== 'drive:new'
        || (int)$rows[1]['quantity'] !== 4 || $rows[1]['vault_image_id'] !== null) exit(1);
      insert_personal_holding($pdo, 99, 'pending', $labels, 2, null, true);
      $personal = array_values(array_filter(personal_holdings($pdo, 99), fn($row) => $row['pose'] === 'ヨリ' && $row['member_name'] === '個人'));
      if (count($personal) !== 1 || (int)$personal[0]['quantity'] !== 8) exit(1);
      // Images attached afterwards keep an existing pose image unless replacement was chosen.
      $yori = catalog_details([1])[1];
      if (attach_pending_image($pdo, 99, $yori, 1, null, 'drive:late', null)) exit(1);
      if (!attach_pending_image($pdo, 99, $yori, 1, null, 'drive:swap', 'new')) exit(1);
      $swapped = $pdo->query('SELECT quantity, vault_image_id FROM holdings WHERE user_id = 99 AND catalog_id = 1')->fetch();
      if ((int)$swapped['quantity'] !== 11 || $swapped['vault_image_id'] !== 'drive:swap') exit(2);
      $pdo->exec("DELETE FROM personal_holdings WHERE id = 'manual-chu'");
      if (!attach_pending_image($pdo, 99, catalog_details([2])[2], 2, null, 'drive:chu', null)) exit(3);
      $chu = $pdo->query('SELECT vault_image_id FROM holdings WHERE user_id = 99 AND catalog_id = 2')->fetchColumn();
      if ($chu !== 'drive:chu') exit(3);
      $own = ['member_name' => '後付け', 'kind_name' => '衣装', 'pose' => 'ヒキ'];
      insert_personal_holding($pdo, 99, 'later', $own, 1, null, true);
      if (!attach_pending_image($pdo, 99, $own, null, 'later', 'drive:own', null)) exit(4);
      if (attach_pending_image($pdo, 99, $own, null, 'later', 'drive:again', null)) exit(4);
      $pdo->rollBack();
    `, photos]);

    setup(['-r', `
      require $argv[1] . '/api/bootstrap.php';
      db()->prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')->execute(['reporter', password_hash('fixture-password', PASSWORD_DEFAULT)]);
    `, photos]);
    const mailDir = join(root, 'mail-system', 'system');
    mkdirSync(mailDir, { recursive: true });
    writeFileSync(join(mailDir, 'mail.php'), `<?php
      function todo_mail_send(array $to, string $subject, string $body, string $html): bool {
        if (is_file(__DIR__ . '/fail')) return false;
        return file_put_contents(__DIR__ . '/sent', $body . "\n", FILE_APPEND) !== false;
      }
    `);

    const credentials = { username: 'demo', password: 'demo1234' };
    const login = async (body = credentials) => {
      const reply = await request('auth', { query: 'action=login', body });
      assert.equal(reply.status, 200);
      return reply.headers.match(/^Set-Cookie: (PVSESSID=[^;]+)/mi)[1];
    };
    const cookie = await login();
    const otherSession = await login();
    assert.equal((await request('auth', { query: 'action=login', body: credentials, ip: '192.0.2.5' })).status, 401);

    const change = (body, options) => request('holdings', { cookie, body, ...options });
    assert.equal((await change({action:'add',items:[{catalog_id:1,quantity:1,replace_drive_file_id:'old'}]})).status,400);
    const list = async () => (await request('holdings', { cookie, query: 'action=list' })).data.holdings;
    assert.equal((await request('photo-format', { body: { text: 'test' } })).status, 401);
    assert.equal((await request('photo-format', { cookie, body: { text: ' ' } })).status, 400);
    assert.equal((await request('photo-format', { cookie, body: { text: 'test' }, site: 'cross-site' })).status, 403);
    assert.equal((await request('photo-format', { cookie, body: { text: 'test' } })).status, 503);
    const add = { action: 'add', operation_id: randomUUID(), items: [{ catalog_id: 1, quantity: 2 }] };
    assert.equal((await change(add, { site: 'cross-site' })).status, 403);
    assert.equal((await change(add, { contentType: 'text/plain' })).status, 415);
    const concurrent = await Promise.all([change(add), change(add, { cookie: otherSession })]);
    assert.deepEqual(concurrent.map(reply => reply.status), [200, 200]);
    assert.equal((await list()).length, 1);
    assert.equal(Number((await list())[0].quantity), 2);
    assert.equal((await change({ ...add, items: [{ catalog_id: 1, quantity: 5 }] })).status, 409);
    assert.equal((await change({
      ...add, operation_id: randomUUID(), items: [{ catalog_id: 2, quantity: 1 }, { catalog_id: 999, quantity: 1 }],
    })).status, 400);
    assert.equal((await list()).length, 1);
    const committed = await change({ action: 'cancel_upload', operation_id: add.operation_id });
    assert.deepEqual([committed.status, committed.data.cancelled], [200, false]);
    assert.equal(Number((await list())[0].quantity), 2);
    const cancelled = { action: 'add', operation_id: randomUUID(), items: [{ catalog_id: 2, quantity: 1 }] };
    assert.equal((await change({ action: 'cancel_upload', operation_id: cancelled.operation_id })).data.cancelled, true);
    const late = await change(cancelled);
    assert.deepEqual([late.status, late.data.error], [409, 'upload_cancelled']);
    assert.equal((await list()).length, 1);
    assert.equal((await change({ action: 'cancel_upload', operation_id: 'bad' })).status, 400);
    const pending = await change({ action: 'add', operation_id: randomUUID(), items: [{ catalog_id: 1, quantity: 1, image_pending: true }] });
    assert.equal(pending.status, 200);
    assert.equal(Number((await list())[0].quantity), 3);
    assert.equal((await change({ action: 'add', items: [{ catalog_id: 1, quantity: 1, image_pending: true, drive_file_id: 'x' }] })).status, 400);
    assert.equal((await change({ action: 'attach_pending', operation_id: 'bad', catalog_id: 1, drive_file_id: 'x' })).status, 400);
    assert.equal((await change({ action: 'attach_pending', operation_id: randomUUID(), catalog_id: 1, drive_file_id: 'x', replace_drive_file_id: 'x' })).status, 400);

    const holding = (await list())[0];
    const update = { action: 'update', id: holding.id, quantity: 3, expected_quantity: 2 };
    assert.equal((await change(update)).status, 200);
    assert.equal((await change(update)).status, 200);
    const conflict = await change({ ...update, quantity: 4 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.quantity, 3);

    const csv = '\uFEFFメンバー,種別,ポーズ,枚数\r\n検証メンバー,検証衣装,ヨリ,1\r\n検証メンバー,検証衣装,チュウ,4\r\n';
    assert.equal((await change({ action: 'restore_preview', csv })).data.quantity, 4);
    assert.equal((await list()).length, 1);
    assert.equal((await change({ action: 'restore', csv })).data.quantity, 4);
    assert.equal((await change({ action: 'restore', csv })).data.quantity, 0);
    assert.deepEqual((await list()).map(item => Number(item.quantity)), [3, 4]);

    // 取得日: 登録した日（日本時間）が入り、写真ごとに変えられ、CSV にも含まれる
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
    assert.deepEqual((await list()).map(item => item.acquired_on), [today, today]);
    const acquired = await change({ action: 'acquired', catalog_id: 1, date: '2025/4/9' });
    assert.deepEqual([acquired.status, acquired.data.acquired_on], [200, '2025-04-09']);
    assert.equal((await change({ action: 'acquired', catalog_id: 1, date: '2999-01-01' })).data.error, 'invalid_acquired_date');
    assert.equal((await change({ action: 'acquired', catalog_id: 1, date: '2025-02-30' })).status, 400);
    assert.equal((await change({ action: 'acquired', catalog_id: 3, date: '2025-01-01' })).status, 404);
    assert.equal((await request('holdings', { cookie: otherSession, query: 'action=csv' })).status, 200);
    const exported = (await request('holdings', { cookie, query: 'action=csv' })).data;
    assert.equal(exported.count, 2);
    assert.equal(exported.csv, '﻿メンバー,種別,ポーズ,枚数,登録区分,取得日\r\n'
      + '検証メンバー,検証衣装,ヨリ,3,カタログ,2025-04-09\r\n検証メンバー,検証衣装,チュウ,4,カタログ,' + today + '\r\n');
    // 書き出した CSV はそのまま復元でき、取得日が早い日に合わさる（空欄は今の記録のまま）
    assert.equal((await change({ action: 'restore', csv: exported.csv })).data.quantity, 0);
    const dated = 'メンバー,種別,ポーズ,枚数,登録区分,取得日\n検証メンバー,検証衣装,ヨリ,2,カタログ,2024/2/1\n'
      + '検証メンバー,検証衣装,ヨリ,1,カタログ,2024-05-01\n検証メンバー,検証衣装,チュウ,4,カタログ,\n';
    assert.equal((await change({ action: 'restore', csv: dated })).data.quantity, 0);
    assert.deepEqual((await list()).map(item => item.acquired_on), ['2024-02-01', today]);
    const badDate = await change({ action: 'restore_preview', csv: 'メンバー,種別,ポーズ,枚数,登録区分,取得日\n検証メンバー,検証衣装,ヨリ,1,カタログ,昨日\n' });
    assert.deepEqual([badDate.status, badDate.data.error], [400, 'invalid_collection_csv']);
    // Drive 未設定の環境では、自動バックアップは何もせずに知らせるだけ
    assert.deepEqual((await request('drive', { cookie, query: 'action=backup', body: {} })).data, { status: 'not_configured' });
    assert.equal((await request('drive', { query: 'action=backup', body: {} })).status, 401);
    setup(['-r', `
      require $argv[1] . '/api/bootstrap.php';
      require $argv[1] . '/api/drive-lib.php';
      require $argv[1] . '/api/drive-backup.php';
      // 日本時間の日時で名前を付け、新しい順に10個を残す
      if (drive_backup_name(1797579720) !== '所持枚数_261218_1642.csv') exit(1);
      $files = [];
      for ($i = 1; $i <= 12; $i++) $files[] = ['id' => 'file' . str_repeat('x', 20) . $i, 'createdTime' => sprintf('2026-12-%02dT00:00:00Z', $i)];
      shuffle($files);
      if (drive_backup_expired($files) !== ['file' . str_repeat('x', 20) . '2', 'file' . str_repeat('x', 20) . '1']) exit(2);
      if (drive_backup_expired(array_slice($files, 0, 10)) !== []) exit(3);
    `, photos]);

    assert.equal((await request('wishlist')).status, 401);
    const wish = await request('wishlist', { cookie, body: { catalog_id: 3, quantity: 2 } });
    assert.equal(wish.status, 200);
    assert.equal(Number((await request('wishlist', { cookie })).data.items[0].quantity), 2);

    const listing = await request('trade', { cookie, body: {
      action: 'publish', revision: 0, alias: '検証用', contact: 'test_owner',
      mode: 'mail', give: [{ catalog_id: 1, quantity: 2 }], want: [{ catalog_id: 3, quantity: 1 }],
    } });
    assert.equal(listing.status, 200);
    const previous = listing.data.token;
    // Guests can browse public listings, but get no account data.
    const guestBoard = await request('trade');
    assert.equal(guestBoard.status, 200);
    assert.equal(guestBoard.data.listings.length, 1);
    assert.equal(guestBoard.data.own, null);
    assert.equal(guestBoard.data.saved_contact, '');
    assert.equal(guestBoard.data.preview, true);
    assert.equal(guestBoard.data.listings[0].contact, '');
    assert.notEqual(guestBoard.data.listings[0].token, previous);
    assert.equal(guestBoard.data.listings[0].img_sig, undefined);
    const share = token => request('trade', { query: 'token=' + token });
    assert.equal((await share(previous)).data.listings.length, 1);
    const reporter = await login({ username: 'reporter', password: 'fixture-password' });
    const report = { action: 'report', token: previous, reason: '掲載内容を確認してください' };
    assert.equal((await request('trade', { body: report })).status, 401);
    assert.equal((await request('trade', { cookie, body: report })).status, 404);
    const submitted = await request('trade', { cookie: reporter, body: report });
    assert.deepEqual(submitted.data, { ok: true, mail_sent: true });
    const repeated = await request('trade', { cookie: reporter, body: report });
    assert.equal(repeated.data.already_reported, true);
    assert.equal(readFileSync(join(mailDir, 'sent'), 'utf8').split(report.reason).length, 2);
    const rotate = { action: 'rotate_link', token: previous, revision: 1 };
    assert.equal((await request('trade', { body: rotate })).status, 401);
    const refreshed = await request('trade', { cookie, body: rotate });
    assert.equal(refreshed.status, 200);
    assert.deepEqual((await share(previous)).data.listings, []);
    const token = refreshed.data.token;
    assert.equal((await share(token)).data.listings.length, 1);
    assert.equal((await share(token)).data.items, undefined);

    const settle = { action: 'settle', token, revision: 2, operation_id: randomUUID(),
      give: [{ catalog_id: 1, quantity: 1 }], want: [{ catalog_id: 3, quantity: 1 }] };
    assert.equal((await request('trade', { body: settle })).status, 401);
    assert.equal((await request('trade', { cookie, body: { ...settle, give: [{ catalog_id: 1, quantity: 3 }] } })).status, 409);
    assert.equal((await request('trade', { cookie, body: settle })).status, 200);
    assert.equal((await request('trade', { cookie, body: settle })).status, 200);
    assert.deepEqual((await list()).map(item => Number(item.quantity)), [2, 4, 1]);
    const remainder = (await share(token)).data.listings[0];
    assert.deepEqual(remainder.want, []);
    assert.equal(remainder.give[0].quantity, 1);

    setup(['-r', "require $argv[1]; db()->prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')->execute(['partner', password_hash('test-partner', PASSWORD_DEFAULT)]);", join(photos, 'api/bootstrap.php')]);
    const partnerLogin = await request('auth', { query: 'action=login', body: { username: 'partner', password: 'test-partner' } });
    assert.equal(partnerLogin.status, 200);
    const partner = partnerLogin.headers.match(/^Set-Cookie: (PVSESSID=[^;]+)/mi)[1];
    assert.equal((await request('trade', { cookie: partner })).data.listings.length, 1);
    const edit = { action: 'publish', token, revision: 3, alias: '検証用', contact: 'test_owner', mode: 'mail',
      visibility: 'link', modes: ['mail', 'live'], dates: ['2099-02-03', '2099-02-01'],
      event: '公演', venue: '会場', rules_confirmed: true, give: [{ catalog_id: 1, quantity: 1 }] };
    assert.equal((await request('trade', { cookie, body: edit })).status, 200);
    assert.equal((await request('trade', { cookie: partner })).data.listings.length, 0);
    assert.equal((await request('trade')).data.listings.length, 0);
    const multiListing = (await share(token)).data.listings[0];
    assert.equal(multiListing.visibility, 'link');
    assert.deepEqual(multiListing.modes, ['mail', 'live']);
    assert.deepEqual(multiListing.dates, ['2099-02-01', '2099-02-03']);
    const pause = { action: 'set_paused', token, revision: 4, paused: true };
    assert.equal((await request('trade', { cookie: partner, body: pause })).status, 409);
    assert.equal((await request('trade', { cookie, body: pause })).status, 200);
    assert.deepEqual((await share(token)).data.listings, []);
    assert.equal((await request('trade', { cookie, body: { ...edit, revision: 5 } })).status, 200);
    assert.deepEqual((await share(token)).data.listings, []);
    assert.equal((await request('trade', { cookie, body: { ...pause, revision: 6, paused: false } })).status, 200);
    assert.equal((await share(token)).data.listings.length, 1);

    const personal = { action: 'add_personal', operation_id: randomUUID(), member_name: '検証メンバー',
      kind_name: '未掲載衣装', pose: '全身', quantity: 2 };
    const saved = await Promise.all([change(personal), change(personal, { cookie: otherSession })]);
    assert.deepEqual(saved.map(reply => reply.status), [200, 200]);
    const own = (await list()).filter(item => item.personal);
    assert.equal(own.length, 1);
    assert.equal(Number(own[0].quantity), 2);
    assert.equal(own[0].catalog_id, null);
    assert.equal((await request('holdings', { cookie: partner, query: 'action=list' })).data.holdings.length, 0);
    const personalUpdate = { action: 'update', id: own[0].id, expected_quantity: 2, quantity: 3 };
    assert.equal((await change(personalUpdate, { cookie: partner })).status, 409);
    assert.equal((await change(personalUpdate)).status, 200);
    assert.equal(Number((await list()).find(item => item.personal).quantity), 3);
    const personalBackup = 'メンバー,種別,ポーズ,枚数,登録区分\n検証メンバー,未掲載衣装,全身,5,手入力\n';
    assert.equal((await change({ action: 'restore_preview', csv: personalBackup })).data.quantity, 2);
    assert.equal((await change({ action: 'restore', csv: personalBackup })).data.quantity, 2);
    assert.equal((await change({ action: 'restore', csv: personalBackup })).data.quantity, 0);
    assert.equal((await change({ action: 'delete', id: own[0].id })).status, 200);

    const stale = await request('trade', { cookie, body: { action: 'start_exchange', token, revision: 7 } });
    assert.equal(stale.status, 200);
    assert.equal((await request('trade', { cookie: partner, query: 'exchange=' + stale.data.token })).status, 200);
    setup(['-r', `
      require $argv[1];
      db()->prepare('INSERT INTO trade_exchange_images (exchange_token, sender_id, catalog_id, webp) VALUES (?, 1, 1, ?)')
          ->execute([$argv[2], 'drive:invalidated']);
    `, join(photos, 'api/bootstrap.php'), stale.data.token]);
    const qrListing = { ...edit, revision: 7, want: [{ catalog_id: 2, quantity: 1 }] };
    assert.equal((await request('trade', { cookie, body: qrListing })).status, 200);
    assert.equal((await request('trade', { cookie: partner, query: 'exchange=' + stale.data.token })).status, 404);
    assert.equal((await request('trade', { cookie: partner, body: { action: 'complete_exchange', exchange: stale.data.token } })).status, 409);
    assert.equal((await request('trade', { cookie, body: {
      action: 'review_submit', exchange: stale.data.token, rating: 5,
    } })).status, 404);
    setup([join(photos, 'tools/cleanup-trade-images.php')]);
    setup(['-r', `
      require $argv[1];
      if ((int)db()->query('SELECT COUNT(*) FROM trade_exchange_images')->fetchColumn() !== 0) exit(1);
    `, join(photos, 'api/bootstrap.php')]);
    const start = await request('trade', { cookie, body: { action: 'start_exchange', token, revision: 8 } });
    assert.equal(start.status, 200);
    const exchange = start.data.token;
    const complete = { action: 'complete_exchange', exchange };
    assert.equal((await request('trade', { query: 'exchange=' + exchange })).status, 401);
    assert.equal((await request('trade', { cookie, body: complete })).status, 403);
    const preview = await request('trade', { cookie: partner, query: 'exchange=' + exchange });
    assert.equal(preview.data.exchange.give[0].catalog_id, 2);
    assert.equal(preview.data.exchange.want[0].catalog_id, 1);
    // The scanner's input waits for the presenter's check; nothing moves until the presenter confirms.
    const proposed = await request('trade', { cookie: partner, body: complete });
    assert.equal(proposed.status, 200);
    assert.equal(proposed.data.exchange.completed_at, 0);
    assert.equal(proposed.data.exchange.proposal.rev, 1);
    const confirm = rev => request('trade', { cookie, body: { action: 'confirm_exchange', exchange, rev } });
    assert.equal((await request('trade', { cookie: partner, body: { action: 'confirm_exchange', exchange, rev: 1 } })).status, 404);
    assert.equal((await confirm(1)).status, 409);
    assert.equal(Number((await list()).find(item => item.catalog_id === 1).quantity), 2);
    assert.equal(await change({ action: 'add', items: [{ catalog_id: 2, quantity: 2 }] }, { cookie: partner }).then(reply => reply.status), 200);
    setup(['-r', `
      require $argv[1];
      $pdo = db();
      $partner = $pdo->query("SELECT id FROM users WHERE username = 'partner'")->fetchColumn();
      $put = $pdo->prepare('INSERT INTO trade_exchange_images (exchange_token, sender_id, catalog_id, webp) VALUES (?, ?, ?, ?)');
      $listing = $pdo->prepare('INSERT INTO trade_listing_images (listing_token, owner_id, catalog_id, webp) VALUES (?, ?, ?, ?)');
      $ownerPhoto = 'drive:ownerPhoto';
      $partnerPhoto = 'drive:partnerPhoto';
      foreach ([[$listing, $argv[3], 1, 1, $ownerPhoto], [$put, $argv[2], $partner, 2, $partnerPhoto]] as [$stmt, $token, $sender, $id, $ref]) {
        $stmt->bindValue(1, $token);
        $stmt->bindValue(2, $sender, PDO::PARAM_INT);
        $stmt->bindValue(3, $id, PDO::PARAM_INT);
        $stmt->bindValue(4, $ref, PDO::PARAM_LOB);
        $stmt->execute();
      }
    `, join(photos, 'api/bootstrap.php'), exchange, token]);
    assert.deepEqual((await share(token)).data.listings[0].image_ids, [1]);
    assert.equal((await request('trade', { cookie: partner, body: complete })).data.exchange.proposal.rev, 2);
    assert.equal((await confirm(1)).data.error, 'exchange_proposal_changed');
    assert.equal(Number((await list()).find(item => item.catalog_id === 1).quantity), 2);
    for (const _ of [1, 2]) assert.equal((await confirm(2)).status, 200);
    assert.equal((await request('trade', { cookie: partner, body: complete })).data.exchange.completed_at > 0, true);
    assert.equal(Number((await list()).find(item => item.catalog_id === 1).quantity), 1);
    assert.equal(Number((await list()).find(item => item.catalog_id === 2).quantity), 5);
    assert.deepEqual((await share(token)).data.listings, []);
    assert.equal((await request('trade', { query: 'action=listing_image&token=' + token + '&catalog_id=1' })).status, 404);
    const partnerStock = (await request('holdings', { cookie: partner, query: 'action=list' })).data.holdings;
    assert.deepEqual(partnerStock.map(item => [item.catalog_id, Number(item.quantity)]).sort(), [[1, 1], [2, 1]]);
    const history = who => request('trade', { cookie: who, query: 'action=history' });
    assert.equal((await history(cookie)).data.history[0].counterparty, 'partner');
    assert.equal((await history(partner)).data.history[0].counterparty, '検証用');
    assert.deepEqual((await history(reporter)).data.history, []);
    assert.deepEqual((await history(cookie)).data.history[0].review, { completed: false, can_submit: true, expired: false });
    const submitReview = (who, rating) => request('trade', { cookie: who,
      body: { action: 'review_submit', exchange, rating } });
    assert.equal((await request('trade', { body: { action: 'review_submit', exchange, rating: 5 } })).status, 401);
    assert.equal((await submitReview(reporter, 5)).status, 404);
    assert.equal((await submitReview(cookie, 6)).status, 400);
    assert.equal((await submitReview(cookie, 5)).status, 200);
    assert.equal((await submitReview(cookie, 1)).status, 409);
    const blindSummary = spawnSync('php', ['-r', `require $argv[1]; require $argv[2];
      $partner = db()->query("SELECT id FROM users WHERE username = 'partner'")->fetchColumn();
      echo json_encode(trade_review_summaries(db(), [(int)$partner]));`,
      join(photos, 'api/bootstrap.php'), join(photos, 'api/trade-reviews.php')], { encoding: 'utf8' });
    assert.equal(blindSummary.status, 0, blindSummary.stderr);
    assert.deepEqual(JSON.parse(blindSummary.stdout), []);
    assert.equal((await submitReview(partner, 4)).status, 200);
    assert.equal((await history(cookie)).data.history[0].review.completed, true);
    assert.equal((await history(partner)).data.history[0].review.completed, true);
    const summary = spawnSync('php', ['-r', `require $argv[1]; require $argv[2];
      $partner = db()->query("SELECT id FROM users WHERE username = 'partner'")->fetchColumn();
      echo json_encode(trade_review_summaries(db(), [1, (int)$partner]));`,
      join(photos, 'api/bootstrap.php'), join(photos, 'api/trade-reviews.php')], { encoding: 'utf8' });
    assert.equal(summary.status, 0, summary.stderr);
    const partnerId = Number(spawnSync('php', ['-r', `require $argv[1]; echo db()->query("SELECT id FROM users WHERE username = 'partner'")->fetchColumn();`,
      join(photos, 'api/bootstrap.php')], { encoding: 'utf8' }).stdout);
    assert.deepEqual(JSON.parse(summary.stdout), {
      1: { average: 4, count: 1 },
      [partnerId]: { average: 5, count: 1 },
    });
    const expiredExchange = 'e'.repeat(32);
    setup(['-r', `require $argv[1];
      $partner = db()->query("SELECT id FROM users WHERE username = 'partner'")->fetchColumn();
      db()->prepare('INSERT INTO trade_exchanges (token, owner_id, partner_id, listing_token, listing_revision, payload, expires_at, completed_at)
        VALUES (?, 1, ?, ?, 0, ?, 0, ?)')->execute([$argv[2], $partner, str_repeat('0', 32),
          json_encode(['alias' => '検証用', 'give' => [], 'want' => []]), time() - 31 * 86400]);`,
      join(photos, 'api/bootstrap.php'), expiredExchange]);
    const oldExchange = (await history(cookie)).data.history.find(item => item.token === expiredExchange);
    assert.equal(oldExchange.review.expired, true);
    assert.equal((await request('trade', { cookie, body: {
      action: 'review_submit', exchange: expiredExchange, rating: 5,
    } })).status, 410);
    assert.equal((await history(cookie)).data.history[0].images[0].saved, false);
    const acknowledge = (who, catalog_id) => request('trade', {
      cookie: who, body: { action: 'save_exchange_image', exchange, catalog_id },
    });
    assert.equal((await acknowledge(reporter, 2)).status, 404);
    assert.equal((await acknowledge(cookie, 2)).status, 409);
    // A representative photo on these received poses avoids a duplicate Drive upload.
    setup(['-r', `
      require $argv[1];
      $pdo = db();
      $partner = $pdo->query("SELECT id FROM users WHERE username = 'partner'")->fetchColumn();
      $photo = $pdo->prepare('UPDATE holdings SET vault_image_id = ? WHERE user_id = ? AND catalog_id = ?');
      $photo->execute(['drive:placeholder_owner', 1, 2]);
      $photo->execute(['drive:placeholder_partner', $partner, 1]);
    `, join(photos, 'api/bootstrap.php')]);
    assert.equal((await acknowledge(cookie, 2)).status, 200);
    const assertRemainingBytes = count => setup(['-r', `
      require $argv[1];
      $query = db()->prepare('SELECT COUNT(*) FROM trade_exchange_images WHERE exchange_token = ? AND webp IS NOT NULL');
      $query->execute([$argv[2]]);
      if ((int)$query->fetchColumn() !== (int)$argv[3]) exit(1);
    `, join(photos, 'api/bootstrap.php'), exchange, String(count)]);
    assertRemainingBytes(2);
    assert.equal((await acknowledge(partner, 1)).status, 200);
    assertRemainingBytes(0);
    assert.equal((await acknowledge(partner, 1)).status, 200);
    assert.equal((await history(partner)).data.history[0].images[0].saved, true);

    setup(['-r', `
      require $argv[1];
      $pdo = db();
      $photo = $pdo->prepare('INSERT INTO holdings (user_id, catalog_id, quantity, vault_image_id) VALUES (1, 3, 2, ?)');
      $photo->execute(['drive:representative']);
    `, join(photos, 'api/bootstrap.php')]);
    const changePose = { action: 'update_pose', member_name: '検証メンバー', kind_name: '検証衣装',
      pose: '座り', quantity: 2, expected_quantity: 3 };
    assert.equal((await change({ ...changePose, expected_quantity: 5 })).status, 409);
    assert.equal((await change(changePose)).status, 200);
    assert.equal((await change(changePose)).status, 200);
    const poseRows = (await list()).filter(item => item.catalog_id === 3);
    assert.equal(poseRows.length, 1);
    assert.equal(poseRows[0].drive_file_id, 'representative');
    assert.equal(Number(poseRows[0].quantity), 2);

    const detach = { action: 'detach', id: poseRows[0].id, drive_file_id: 'representative' };
    assert.equal((await request('holdings', { cookie: partner, body: detach })).status, 409);
    assert.equal((await change({ ...detach, drive_file_id: 'different' })).status, 409);
    assert.equal((await change(detach)).status, 200);
    const detached = (await list()).find(item => item.id === detach.id);
    assert.equal(detached.drive_file_id, null);
    assert.equal(detached.quantity, 2);

    const quotaListing = await request('trade', { cookie, body: {
      ...edit, visibility: 'public', token: '', revision: 0, give: [{ catalog_id: 1, quantity: 1 }, { catalog_id: 2, quantity: 1 }],
    } });
    assert.equal(quotaListing.status, 200);
    const quotaToken = quotaListing.data.token;
    const ownItems = await request('trade', { cookie, query: 'action=own_items' });
    assert.equal(ownItems.data.own.token, quotaToken);
    assert.equal(ownItems.data.own.give.length, 2);
    assert.equal((await request('trade', { query: 'action=own_items' })).status, 401);
    setup(['-r', `
      require $argv[1];
      $pdo = db();
      $exchange = $pdo->prepare('INSERT INTO trade_exchanges (token, owner_id, listing_token, listing_revision, payload, expires_at) VALUES (?, 1, ?, 1, ?, ?)');
      $image = $pdo->prepare('INSERT INTO trade_exchange_images (exchange_token, sender_id, catalog_id, webp) VALUES (?, 1, ?, ?)');
      foreach ([str_repeat('a', 32) => time() + 600, str_repeat('b', 32) => time() - 600] as $token => $expires) {
        $exchange->execute([$token, $argv[2], '{}', $expires]);
        for ($i = 1; $i <= 49; $i++) $image->execute([$token, $i, 'quota fixture']);
      }
    `, join(photos, 'api/bootstrap.php'), quotaToken]);
    const usage = who => request('trade', { cookie: who, query: 'action=image_quota' });
    assert.equal((await usage('')).status, 401);
    assert.deepEqual((await usage(cookie)).data, { used: 49, limit: 50 });
    const share_ = (action, fields) => request('trade', { cookie, body: { action, ...fields } });
    // Only the reference to the owner's Drive file is stored, never the bytes.
    assert.equal((await share_('share_listing_image', { token: quotaToken, revision: 1, catalog_id: 1 })).data.error, 'exchange_image_no_drive');
    setup(['-r', `
      require $argv[1];
      db()->exec("UPDATE holdings SET vault_image_id = 'drive:own' || catalog_id WHERE user_id = 1 AND catalog_id IN (1, 2)");
    `, join(photos, 'api/bootstrap.php')]);
    const staleUpload = await share_('share_exchange_image', { exchange: stale.data.token, catalog_id: 1 });
    assert.equal(staleUpload.status, 404);
    const publishPhoto = id => share_('share_listing_image', { token: quotaToken, revision: 1, catalog_id: id });
    assert.equal((await publishPhoto(1)).status, 200);
    setup(['-r', `
      require $argv[1];
      $stored = db()->prepare('SELECT webp FROM trade_listing_images WHERE listing_token = ? AND catalog_id = 1');
      $stored->execute([$argv[2]]);
      if ($stored->fetchColumn() !== 'drive:own1') exit(1);
    `, join(photos, 'api/bootstrap.php'), quotaToken]);
    assert.deepEqual((await usage(cookie)).data, { used: 50, limit: 50 });
    assert.equal((await publishPhoto(1)).status, 200);
    assert.equal((await publishPhoto(2)).data.error, 'exchange_image_limit');
    const newLink = await request('trade', { cookie, body: { action: 'start_exchange', token: quotaToken, revision: 1 } });
    assert.equal(newLink.status, 200);
    const qrImage = await share_('share_exchange_image', { exchange: newLink.data.token, catalog_id: 1 });
    assert.equal(qrImage.data.error, 'exchange_image_limit');
    assert.deepEqual((await usage(partner)).data, { used: 0, limit: 50 });

    const delayedReport = { action: 'report', token: quotaToken, reason: '再試行の検証' };
    writeFileSync(join(mailDir, 'fail'), '');
    assert.deepEqual((await request('trade', { cookie: reporter, body: delayedReport })).data, { ok: true, mail_sent: false });
    assert.equal(readFileSync(join(mailDir, 'sent'), 'utf8').includes(delayedReport.reason), false);
    rmSync(join(mailDir, 'fail'));
    setup([join(photos, 'tools/retry-trade-reports.php')]);
    assert.equal(readFileSync(join(mailDir, 'sent'), 'utf8').includes(delayedReport.reason), false);
    setup(['-r', "require $argv[1]; db()->exec('UPDATE trade_report_notifications SET due_at = 0');",
      join(photos, 'api/bootstrap.php')]);
    setup([join(photos, 'tools/retry-trade-reports.php')]);
    setup([join(photos, 'tools/retry-trade-reports.php')]);
    assert.equal(readFileSync(join(mailDir, 'sent'), 'utf8').split(delayedReport.reason).length, 2);
    assert.equal((await request('trade', { cookie: reporter, body: delayedReport })).data.mail_sent, true);

    for (const action of ['thread_open', 'thread_send', 'chat_send', 'thread_exchange', 'chat_report', 'push_subscribe', 'plan_share']) {
      assert.equal((await request('trade', { cookie, body: { action } })).status, 410);
    }
    for (const action of ['threads', 'thread', 'chat_private', 'chat', 'unread', 'push_key']) {
      assert.equal((await request('trade', { cookie, query: 'action=' + action })).status, 410);
    }
    const newPlan = { action: 'plan_save', partner_user_id: partnerLogin.data.user_id,
      partner_name: '交換相手', note: '自分用のメモ', give: [], want: [{ catalog_id: 1, quantity: 1 }] };
    assert.equal((await request('trade', { cookie, body: { ...newPlan, thread: 1 } })).status, 410);
    const privatePlan = (await request('trade', { cookie, body: newPlan })).data.plan;
    assert.equal(privatePlan.shared, false);
    const peerPlans = (await request('trade', { cookie: partner, query: 'action=plans' })).data.plans;
    assert.ok(!peerPlans.some(plan => plan.id === privatePlan.id));
    assert.equal((await request('trade', { cookie: partner, body: { ...newPlan, id: privatePlan.id } })).status, 404);
    setup([join(photos, 'tools/setup-trade.php')]); // upgrades can be safely repeated
    const comments = who => request('trade', { cookie: who, query: 'action=comments&token=' + quotaToken });
    const addComment = (who, text) => request('trade', { cookie: who, body: { action: 'comment_add', token: quotaToken, text } });
    const removeComment = (who, id) => request('trade', { cookie: who, body: { action: 'comment_delete', token: quotaToken, id } });
    assert.equal((await addComment('', '未ログイン')).status, 401);
    assert.equal((await addComment(reporter, '　')).status, 400);
    assert.equal((await addComment(reporter, '\u200b')).status, 400);
    assert.equal((await request('trade', { query: 'action=comments&token=bad' })).status, 400);
    assert.equal((await request('trade', { query: 'action=comments&token=' + quotaToken + '&before=1' })).status, 400);
    assert.equal((await addComment(reporter, 'あ'.repeat(401))).status, 400);
    const posted = await addComment(reporter, '交換希望です');
    assert.equal(posted.status, 200);
    const id = posted.data.comments[0].id;
    assert.equal(posted.data.comments[0].mine, true);
    assert.equal(posted.data.total, 1);
    assert.match(posted.data.author, /^参加者 [a-f0-9]{6}$/);
    assert.equal((await addComment(reporter, '連投')).status, 429);
    assert.equal((await request('trade', { cookie })).data.own.comment_count, 1);
    assert.equal((await request('trade', { query: 'token=' + quotaToken })).data.listings[0].comment_count, 1);
    assert.equal((await request('trade', { cookie: reporter, query: 'action=comments&token=' + quotaToken })).data.author, posted.data.author);
    const visible = (await comments()).data.comments[0];
    assert.equal(visible.text, '交換希望です');
    assert.equal(visible.removable, false);
    assert.equal(visible.user_id, undefined);
    assert.equal((await removeComment(partner, id)).status, 404);
    assert.equal((await removeComment(cookie, 'malformed')).status, 400);
    assert.equal((await removeComment('', id)).status, 401);
    const commentReport = { action: 'comment_report', id, token: quotaToken, reason: 'コメント通報テスト',
      excerpt: [{ text: '利用者が差し替えた本文' }] };
    assert.equal((await request('trade', { cookie: reporter, body: commentReport })).status, 404);
    assert.deepEqual((await request('trade', { cookie: partner, body: commentReport })).data, { ok: true, mail_sent: true });
    assert.equal((await request('trade', { cookie: partner, body: commentReport })).data.already_reported, true);
    const sent = readFileSync(join(mailDir, 'sent'), 'utf8');
    assert.match(sent, /通報時の公開コメント[\s\S]*交換希望です/);
    assert.doesNotMatch(sent, /利用者が差し替えた本文/);
    assert.equal((await removeComment(cookie, id)).status, 200);
    assert.deepEqual((await comments()).data.comments, []);
    // Replies can arrive in the same second. Their order must follow posting order.
    for (let n = 0; n < 3; n++) {
      const first = (await addComment(reporter, '交換できますか？')).data.comments[0];
      const reply = (await addComment(partner, '確認します')).data.comments;
      assert.deepEqual(reply.map(item => item.text), ['確認します', '交換できますか？']);
      assert.equal(reply[1].id, first.id);
      assert.equal((await removeComment(partner, reply[0].id)).status, 200);
      assert.equal((await removeComment(reporter, first.id)).status, 200);
    }

    // The person showing the QR decides what they give; the scanner only sees that selection.
    const picked = await request('trade', { cookie, body: { action: 'start_exchange', token: quotaToken, revision: 1, give: [{ catalog_id: 2, quantity: 1 }] } });
    assert.equal(picked.status, 200);
    const pickedView = await request('trade', { cookie: partner, query: 'exchange=' + picked.data.token });
    assert.deepEqual(pickedView.data.exchange.want.map(card => [card.catalog_id, card.quantity]), [[2, 1]]);
    assert.equal((await request('trade', { cookie, body: { action: 'start_exchange', token: quotaToken, revision: 1, give: [{ catalog_id: 2, quantity: 9 }] } })).status, 400);
    assert.equal((await request('trade', { cookie, body: { action: 'start_exchange', token: quotaToken, revision: 1, give: [{ catalog_id: 3, quantity: 1 }] } })).status, 400);

    const changeListing = (revision, fields) => request('trade', { cookie, body: { ...edit, visibility: 'public', token: quotaToken, revision, ...fields } });
    const answer = await addComment(cookie, '募集主からのお返事');
    assert.equal(answer.data.comments[0].author, '募集主');
    assert.equal((await changeListing(1, { accept_comments: false })).status, 200);
    const closed = (await comments()).data;
    assert.equal(closed.open, false);
    assert.equal(closed.comments[0].text, '募集主からのお返事');
    assert.equal((await addComment(reporter, '受付停止')).status, 403);
    assert.equal((await changeListing(2, { visibility: 'link' })).status, 200);
    assert.equal((await comments(cookie)).status, 404);
    assert.equal((await addComment(reporter, '限定募集')).status, 404);
    assert.equal((await changeListing(3, { accept_comments: true })).status, 200);
    const pauseListing = (revision, paused) => request('trade', { cookie, body: { action: 'set_paused', token: quotaToken, revision, paused } });
    assert.equal((await pauseListing(4, true)).status, 200);
    assert.equal((await comments()).status, 404);
    assert.equal((await addComment(reporter, '一時停止中')).status, 404);
    assert.equal((await pauseListing(5, false)).status, 200);

    const fixture = code => setup(['-r', 'require $argv[1]; $db = db(); $token = $argv[2]; ' + code,
      join(photos, 'api/bootstrap.php'), quotaToken]);
    fixture(`$db->prepare("UPDATE trade_listings SET live_date = '2000-01-01' WHERE token = ?")->execute([$token]);`);
    assert.equal((await comments(cookie)).status, 404);
    assert.equal((await addComment(reporter, '期限切れ')).status, 404);
    fixture(`$db->prepare('UPDATE trade_listings SET live_date = NULL WHERE token = ?')->execute([$token]);
      $insert = $db->prepare("INSERT INTO trade_public_comments VALUES (?, ?, 42, '参加者 012345', 'テスト用', ?)");
      for ($n = 0; $n < 52; $n++) $insert->execute([$token, sprintf('%024x', $n), time() - 100]);`);
    const page1 = (await comments()).data;
    assert.equal(page1.comments.length, 50);
    assert.equal(page1.total, 53);
    assert.equal((await addComment(partner, '新着')).status, 200);
    const page2 = (await request('trade', { query: 'action=comments&token=' + quotaToken + '&before=' + encodeURIComponent(page1.next) })).data;
    assert.equal(page2.next, null);
    assert.equal(new Set([...page1.comments, ...page2.comments].map(row => row.id)).size, 53);
    assert.equal(page2.comments.length, 3);
    const rotated = await request('trade', { cookie, body: { action: 'rotate_link', token: quotaToken, revision: 6 } });
    assert.equal(rotated.status, 200);
    assert.equal((await comments()).status, 404);
    const newToken = rotated.data.token;
    assert.equal((await request('trade', { query: 'action=comments&token=' + newToken })).data.total, 54);
    assert.equal((await request('trade', { cookie, body: { action: 'close', revision: 7, token: newToken } })).status, 200);
    fixture(`if ((int)$db->query('SELECT COUNT(*) FROM trade_public_comments')->fetchColumn() !== 0) exit(1);`);
  }
));

async function tradeFixture({ request, photos, setup }) {
  setup(['-r', `require $argv[1];
    $new = db()->prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)');
    foreach (['hana', 'ao'] as $name) $new->execute([$name, password_hash('demo1234', PASSWORD_DEFAULT)]);`, join(photos, 'api/bootstrap.php')]);
  const login = async username => {
    const auth = await request('auth', { body: { action: 'login', username, password: 'demo1234' } });
    assert.equal(auth.status, 200);
    return auth.headers.match(/^Set-Cookie: (PVSESSID=[^;]+)/mi)[1];
  };
  const owner = await login('demo');
  const other = await login('hana');
  const post = (body, cookie = owner) => request('trade', { cookie, body });
  const get = (query, cookie) => request('trade', { query, cookie });
  const cards = (catalog_id, quantity = 1) => [{ catalog_id, quantity }];
  const give = cards(1, 3), want = cards(2);
  const stock = async () => {
    const { holdings } = (await request('holdings', { cookie: owner, query: 'action=list' })).data;
    return Object.fromEntries(holdings.map(h => [h.catalog_id, Number(h.quantity)]));
  };
  assert.equal((await request('holdings', { cookie: owner, body: { action: 'add', items: give } })).status, 200);
  const listing = { action: 'publish', revision: 0, alias: '検証用', mode: 'mail', give, want };
  const published = await post(listing);
  assert.equal(published.status, 200);
  const token = published.data.token;
  const current = async () => (await get('token=' + token)).data.listings[0];
  return { owner, other, login, post, get, cards, stock, listing, token, current };
}

test('公開コメントの複数段の返信、他の募集への返信の拒否、削除済み親への参照', () => withCatalog(async deps => {
  const { post, get, other, login, listing, token } = await tradeFixture(deps);
  const third = await login('ao');
  const second = (await post({ ...listing, give: [] }, other)).data.token;
  assert.ok(second && second !== token);
  const root = (await post({ action: 'comment_add', token, text: '交換できますか？' }, other)).data.comments[0];
  const answer = { action: 'comment_add', token, text: 'はい', parent_id: root.id };
  assert.equal((await post({ ...answer, parent_id: 'test' })).status, 400);
  assert.equal((await post({ ...answer, token: second })).data.error, 'parent_missing');
  const middle = (await post(answer)).data.comments[0];
  assert.equal(middle.parent_id, root.id);
  assert.equal(middle.parent_author, root.author);
  assert.equal(middle.parent_deleted, false);
  const leaf = (await post({ ...answer, text: 'ありがとうございました', parent_id: middle.id }, third)).data.comments[0];
  assert.equal(leaf.parent_id, middle.id);
  assert.equal(leaf.parent_author, '募集主');
  const read = async () => (await get('action=comments&token=' + token)).data;
  assert.equal((await read()).total, 3);
  assert.equal((await post({ action: 'comment_delete', token, id: middle.id })).status, 200);
  const after = await read();
  assert.equal(after.total, 2);
  assert.equal(after.comments[0].parent_id, middle.id);
  assert.equal(after.comments[0].parent_deleted, true);
  assert.equal(after.comments[0].parent_author, null);
  assert.equal(after.comments[0].user_id, undefined);
  assert.equal((await post({ ...answer, parent_id: middle.id })).data.error, 'parent_missing');
  assert.equal((await post({ action: 'close', token, revision: 1 })).status, 200);
  deps.setup(['-r', "require $argv[1]; if ((int) db()->query('SELECT COUNT(*) FROM trade_comment_replies')->fetchColumn()) exit(1);", join(deps.photos, 'api/bootstrap.php')]);
}));

test('予定別の反映設定、複数予定の合算、古いQR、取り消しと二重予約の防止', () => withCatalog(async deps => {
  const { post, get, cards, current, token, other, owner, stock } = await tradeFixture(deps);
  const create = { action: 'plan_save', partner_name: 'A', give: cards(1), want: [...cards(2), ...cards(3)] };
  assert.equal((await post({ ...create, reflect_listing: 'false' })).status, 400);
  const firstCode = await post({ action: 'start_exchange', token, revision: 1, give: cards(1, 3) });
  assert.equal(firstCode.status, 200);
  const a = (await post({ ...create, reflect_listing: true })).data.plan;
  assert.equal(a.reflect_listing, true);
  assert.equal((await get('exchange=' + firstCode.data.token, other)).status, 404);
  const visible = await current();
  assert.equal(visible.give[0].quantity, 2);
  assert.equal(visible.give[0].committed, undefined);
  assert.deepEqual(visible.want, []);
  const own = (await get('', owner)).data.own;
  assert.equal(own.give[0].quantity, 3);
  assert.equal(own.give[0].committed, 1);
  assert.equal(own.want[0].committed, 1);
  const b = (await post({ ...create, partner_name: 'B', give: cards(1, 2), want: [], reflect_listing: false })).data.plan;
  assert.equal(b.reflect_listing, false);
  assert.equal((await current()).give[0].quantity, 2);
  assert.equal((await post(create)).data.error, 'trade_reserved');
  assert.notEqual((await post({ action: 'start_exchange', token, revision: 1, give: cards(1) })).status, 200);
  const qr = (await post({ action: 'start_plan_exchange', plan_id: b.id })).data.token;
  assert.equal((await get('exchange=' + qr, other)).status, 200);
  const edit = { ...create, id: b.id, revision: b.revision, give: cards(1, 2), want: [], reflect_listing: true };
  const changed = await post(edit);
  assert.equal(changed.status, 200);
  assert.equal((await post(edit)).data.error, 'plan_changed');
  assert.equal((await get('exchange=' + qr, other)).status, 404);
  assert.equal(await current(), undefined);
  assert.equal((await get('', other)).data.listings.length, 0);
  assert.equal((await get('action=comments&token=' + token, other)).status, 404);
  assert.equal((await post({ action: 'plan_cancel', id: a.id })).status, 200);
  assert.equal((await current()).give[0].quantity, 1);
  assert.equal((await current()).want[0].catalog_id, 2);
  assert.equal((await post({ action: 'plan_cancel', id: b.id })).status, 200);
  assert.equal((await current()).give[0].quantity, 3);
  assert.deepEqual(await stock(), { 1: 3 });
}));

test('受け取り・発送の取り消しでも二重に差し引かず、反映オフなら完了後も募集を残す', () => withCatalog(async deps => {
  const { post, cards, current, stock } = await tradeFixture(deps);
  const create = { action: 'plan_save', partner_name: 'A', give: cards(1), want: [...cards(2), ...cards(3)] };
  const id = (await post(create)).data.id;
  const progress = (step, on = true) => post({ action: 'plan_progress', id, step, on });
  assert.equal((await progress('received')).data.done, false);
  assert.deepEqual(await stock(), { 1: 3, 2: 1, 3: 1 });
  assert.deepEqual((await current()).want, []);
  assert.equal((await progress('received', false)).status, 200);
  assert.deepEqual(await stock(), { 1: 3 });
  assert.equal((await progress('shipped')).data.applied, true);
  assert.equal((await progress('shipped')).data.applied, false);
  assert.equal((await current()).give[0].quantity, 2);
  assert.equal((await post({ action: 'plan_cancel', id })).data.error, 'plan_already_applied');
  assert.equal((await progress('shipped', false)).data.applied, true);
  assert.deepEqual(await stock(), { 1: 3 });
  assert.equal((await progress('shipped')).data.done, false);
  assert.equal((await progress('received')).data.done, true);
  assert.deepEqual(await stock(), { 1: 2, 2: 1, 3: 1 });
  assert.equal((await current()).give[0].quantity, 2);
  assert.deepEqual((await current()).want, []);
  assert.equal((await post({ action: 'plan_complete', id })).status, 404);
  const off = (await post({ ...create, reflect_listing: false })).data.id;
  assert.equal((await post({ action: 'plan_complete', id: off })).status, 200);
  assert.deepEqual(await stock(), { 1: 1, 2: 2, 3: 2 });
  assert.equal((await current()).give[0].quantity, 2);
}));

test('大きな募集も譲・求を省略せず保存し、所持枚数は検証する', () => withCatalog(async deps => {
  const { post, listing, current, token } = await tradeFixture(deps);
  deps.setup(['-r', `require $argv[1];
    $db = db();
    $db->beginTransaction();
    for ($id = 4; $id <= 1203; $id++) {
      $db->exec("INSERT INTO kinds VALUES ($id, '衣装$id')");
      $db->exec("INSERT INTO catalog VALUES ($id, 1, $id, 'ヨリ')");
      if ($id < 604) $db->exec("INSERT INTO holdings (user_id,catalog_id,quantity) VALUES (1,$id,200)");
    }
    $db->commit();`, join(deps.photos, 'api/bootstrap.php')]);
  const side = start => Array.from({ length: 600 }, (_, i) => ({ catalog_id: start + i, quantity: 150 }));
  const data = { ...listing, token, revision: 1, give: side(4), want: side(604) };
  assert.equal((await post(data)).status, 200);
  const result = await current();
  for (const key of ['give', 'want']) {
    assert.equal(result[key].length, 600);
    assert.equal(result[key][599].quantity, 150);
    assert.equal(Number(result[key][599].catalog_id), data[key][599].catalog_id);
  }
  data.give[0].quantity = 201;
  assert.equal((await post({ ...data, revision: 2 })).data.error, 'trade_stock');
}));
