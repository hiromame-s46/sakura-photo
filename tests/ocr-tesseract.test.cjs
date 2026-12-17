'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

test('Tesseract profiles and existing browser encryption protocol', async () => {
  const root = mkdtempSync(join(tmpdir(), 'photos tesseract-'));
  const photos = join(root, 'photos');
  const installed = join(root, 'tools', 'tesseract');
  const log = join(root, 'calls.jsonl');
  const session = 'ocrfixture1234567890abcdefg';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1sAAAAASUVORK5CYII=', 'base64');
  try {
    for (const dir of [join(photos, '.data'), join(installed, 'bin'), join(installed, 'share', 'tessdata'), join(installed, 'tessdata-standard')]) {
      mkdirSync(dir, { recursive: true });
    }
    cpSync(join(__dirname, '..', 'api'), join(photos, 'api'), { recursive: true });
    for (const profile of ['share/tessdata', 'tessdata-standard']) {
      writeFileSync(join(installed, profile, 'jpn.traineddata'), 'fixture');
    }
    writeFileSync(join(installed, 'bin', 'tesseract'), `#!/usr/bin/env php
<?php
$input = stream_get_contents(STDIN);
if (base64_encode($input) !== '${png.toString('base64')}') exit(1);
file_put_contents(getenv('OCR_TEST_LOG'), json_encode([$argv, getenv('OMP_THREAD_LIMIT')]) . "\\n", FILE_APPEND);
echo "谷口愛季\\nハロウィン衣装\\n";
`, { mode: 0o700 });
    writeFileSync(join(root, 'sess_' + session), 'uid|i:1;');
    function configure(profile) {
      writeFileSync(join(photos, '.data', '.env'), `PHOTOS_DEV_AUTH=1\nOCR_MODE=tesseract\nOCR_TESSERACT_PROFILE=${profile}\n`);
    }
    function request(action, { body, contentType = 'application/json', signedIn = true } = {}) {
      const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const run = spawnSync('php-cgi', ['-d', 'cgi.force_redirect=0', '-d', 'session.save_path=' + root], {
        env: {
          ...process.env, HOME: root, OCR_TEST_LOG: log, REDIRECT_STATUS: '200',
          SCRIPT_FILENAME: join(photos, 'api', 'ocr.php'),
          REQUEST_METHOD: body === undefined ? 'GET' : 'POST', QUERY_STRING: 'action=' + action,
          HTTP_SEC_FETCH_SITE: 'same-origin', REMOTE_ADDR: '127.0.0.1',
          HTTP_COOKIE: signedIn ? 'PVSESSID=' + session : '',
          CONTENT_TYPE: contentType, CONTENT_LENGTH: String(payload.length),
        },
        input: payload, encoding: 'utf8', timeout: 25000,
      });
      assert.equal(run.status, 0, run.error || run.stderr);
      const [headers, ...content] = run.stdout.split(/\r?\n\r?\n/);
      assert.match(headers, /^Content-Type: application\/json/im, run.stdout);
      assert.match(content[0], /^\s*\{/, run.stdout);
      return { status: Number(headers.match(/^Status: (\d+)/mi)?.[1] || 200), data: JSON.parse(content.join('\n\n')) };
    }
    configure('light');
    assert.equal(request('pubkey', { signedIn: false }).status, 401);
    assert.deepEqual(request('capabilities').data, { configured: true, e2e: true, engine: 'tesseract', profile: 'light' });
    const server = request('pubkey').data;
    assert.deepEqual(request('pubkey').data, server);
    assert.equal(statSync(join(photos, '.data', 'ocr-tesseract.pem')).mode & 0o777, 0o600);

    const algorithm = { name: 'ECDH', namedCurve: 'P-256' };
    const pair = await webcrypto.subtle.generateKey(algorithm, false, ['deriveKey']);
    const peer = await webcrypto.subtle.importKey('jwk', server, algorithm, false, []);
    const epk = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    const key = await webcrypto.subtle.deriveKey({ name: 'ECDH', public: peer }, pair.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const cipher = Buffer.from(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, png));
    const envelope = { epk, iv: Buffer.from(iv).toString('base64'), ct: cipher.toString('base64'), layout: 'block' };
    async function scan() {
      const reply = request('e2e', { body: envelope });
      assert.equal(reply.status, 200, JSON.stringify(reply.data));
      assert.deepEqual(Object.keys(reply.data).sort(), ['ct', 'iv']);
      const data = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(reply.data.iv, 'base64') },
        key, Buffer.from(reply.data.ct, 'base64'));
      return JSON.parse(Buffer.from(data));
    }
    assert.equal((await scan()).text, '谷口愛季\nハロウィン衣装');
    configure('standard');
    assert.equal((await scan()).profile, 'standard');
    cipher[cipher.length - 1] ^= 1;
    assert.equal(request('e2e', { body: { ...envelope, ct: cipher.toString('base64') } }).status, 400);

    const boundary = 'photos-ocr-fixture';
    const upload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n`),
      png, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const plain = request('', { body: upload, contentType: 'multipart/form-data; boundary=' + boundary });
    assert.equal(plain.status, 200);
    assert.equal(plain.data.engine, 'tesseract');
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    const command = ['stdin', 'stdout', '-l', 'jpn', '--tessdata-dir'];
    assert.deepEqual(calls, [
      [[join(installed, 'bin', 'tesseract'), ...command, join(installed, 'share', 'tessdata'), '--psm', '6'], '1'],
      [[join(installed, 'bin', 'tesseract'), ...command, join(installed, 'tessdata-standard'), '--psm', '6'], '1'],
      [[join(installed, 'bin', 'tesseract'), ...command, join(installed, 'tessdata-standard')], '1'],
    ]);
    const legacy = join(root, 'legacy ocr');
    writeFileSync(legacy, `#!/usr/bin/env php
<?php
if ($argv[1] === 'pubkey') echo '{"engine":"legacy"}';
elseif ($argv[1] === 'ocr-e2e' && is_array(json_decode(stream_get_contents(STDIN), true))) echo '{"iv":"fixture","ct":"fixture"}';
else exit(1);
`, { mode: 0o700 });
    writeFileSync(join(photos, '.data', '.env'), `PHOTOS_DEV_AUTH=1\nOCR_MODE=cli\nOCR_CLI=${legacy}\n`);
    assert.deepEqual(request('pubkey').data, { engine: 'legacy' });
    assert.deepEqual(request('e2e', { body: envelope }).data, { iv: 'fixture', ct: 'fixture' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
