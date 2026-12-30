'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { gunzipSync } = require('node:zlib');
const file = name => readFileSync(join(__dirname, '..', name));
const source = name => file(name).toString('utf8');

// Exercise the guide's real event handlers with motion disabled. No network or holdings APIs.
function guide({ ios = false, seen = new Map() } = {}) {
  const nodes = new Map();
  const calls = [];
  function Option(label, value) { return { label, value }; }
  const node = () => Object.assign(new EventTarget(), {
    dataset: {}, classList: { toggle() {}, remove() {} }, focus() {},
    children: [], selectedIndex: -1, value: '',
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    replaceChildren(...kids) { this.children = kids; this.selectedIndex = kids.length ? 0 : -1; },
    append(...kids) { this.children.push(...kids); },
    showModal() { this.open = true; },
    close() { this.open = false; this.dispatchEvent(new Event('close')); },
  });
  const get = key => {
    if (!nodes.has(key)) nodes.set(key, node());
    return nodes.get(key);
  };
  const context = {
    $: get, $$: () => [], document: Object.assign(new EventTarget(), { querySelector: () => null, createElement: node }),
    AbortController, Option, Event, photoIcons: { create: node }, normalizeJa: s => s, friendlyError: String,
    post: (...args) => calls.push(args), api: (...args) => calls.push(args),
    navigator: { userAgent: ios ? 'iPhone' : 'desktop' }, matchMedia: () => ({ matches: false }),
    storageGet: key => seen.get(key), storageSet: (key, value) => seen.set(key, value),
    state: { user: { id: 2 } }, photosOffline: false, hasPhotoDrive: () => false, refreshPhotoIcons() {},
  };
  runInNewContext(source('assets/guide.js'), context);
  context.maybeShowPhotoGuide();
  return { get, context, calls, dialog: get('#photo-guide'), next: () => get('#guide-next').onclick() };
}

test('初回の2枚目でメンバー・衣装・ポーズ・枚数を練習でき、所持の登録も通信もしない', async () => {
  const { get, calls, dialog, next } = guide();
  assert.equal(dialog.dataset.scene, 'welcome');
  next();
  assert.equal(dialog.dataset.scene, 'scan');
  get('#guide-sample').dispatchEvent(new Event('click'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('#guide-member').value, 'さくら');
  assert.equal(get('#guide-kind').children.length, 3);
  assert.equal(get('#guide-submit').disabled, true);
  get('#guide-kind').selectedIndex = 1;
  get('#guide-kind').value = '春の制服';
  get('#guide-kind').dispatchEvent(new Event('change'));
  get('#guide-pose').children[3].onclick();
  get('#guide-plus').dispatchEvent(new Event('click'));
  assert.equal(get('#guide-amount').textContent, '2枚');
  assert.equal(get('#guide-submit').disabled, false);
  get('#guide-submit').dispatchEvent(new Event('click'));
  assert.match(get('#guide-read-status').textContent, /さくら.*春の制服.*ヒキ.*2枚/);
  assert.match(get('#guide-read-title').textContent, /練習が完了/);
  assert.deepEqual(calls, []);
  dialog.close();
});

test('表示設定にかかわらず共通のガイドを使い、iPhoneではホーム画面への追加も案内する', () => {
  const seen = new Map([['pv_hide_trade_tab_2', '1'], ['pv_guide_seen_2', '2']]);
  const { get, context, dialog, next } = guide({ ios: true, seen });
  next();
  get('#guide-prev').onclick();
  get('#guide-skip').onclick();
  context.maybeShowPhotoGuide();
  assert.equal(dialog.open, false);
  context.openPhotoGuide();
  for (const scene of ['scan', 'collection', 'trade', 'drive', 'ios']) {
    next();
    assert.equal(dialog.dataset.scene, scene);
  }
  const progress = get('#guide-progress');
  assert.equal(progress.value, progress.max);
  next();
  assert.equal(dialog.open, false);
  assert.equal(seen.get('pv_hide_trade_tab_2'), '1');
  context.state.user.id++;
  context.maybeShowPhotoGuide();
  assert.equal(dialog.open, true);
});

test('トレード専用の案内は共通ガイドを閉じたあとも独立して再生できる', () => {
  const seen = new Map([['pv_guide_seen_2', '3']]);
  const { dialog, context, next } = guide({ seen });
  assert.ok(!dialog.open);
  context.openPhotoGuide('trade');
  for (const scene of ['offer', 'talk', 'plan', 'handoff']) {
    assert.equal(dialog.dataset.scene, scene);
    next();
  }
  assert.equal(dialog.open, false);
  context.maybeShowPhotoGuide();
  assert.equal(dialog.open, false);
  assert.equal(seen.size, 1);
});

test('オンボーディングと紹介ページのキャラクターや背景をオフラインで参照できる', () => {
  const css = source('assets/app.css');
  const worker = source('offline-worker.js');
  const url = source('index.html').match(/assets\/guide\/sakura\.webp\?v=[\w.-]+/)[0];
  assert.ok(worker.includes(url));
  assert.equal(file(url.split('?')[0]).toString('ascii', 8, 12), 'WEBP');
  const pattern = 'guide/pattern.svg';
  const version = css.split("url('" + pattern)[1]?.split("'")[0];
  assert.ok(version?.startsWith('?v='));
  assert.ok(worker.includes('assets/' + pattern + version));
  assert.match(source('assets/' + pattern), /^<svg /);
});

test('UIから指定したアイコンを角丸のSVGで描ける', () => {
  const document = {
    querySelectorAll: () => [],
    createElementNS: (_, tag) => ({
      tag, attrs: {}, children: [],
      setAttribute(name, value) { this.attrs[name] = String(value); },
      append(child) { this.children.push(child); },
      cloneNode() { return this; },
    }),
  };
  const icons = runInNewContext(source('assets/photo-icons.js') + '\nphotoIcons', { document });
  const files = ['index.html', ...readdirSync(join(__dirname, '..', 'assets')).filter(f => f.endsWith('.js')).map(f => 'assets/' + f)];
  const keys = new Set([...source('assets/photo-icons.js').matchAll(/^    "([^"]+)": "M/gm)].map(m => m[1]));
  for (const path of files) {
    for (const [, key] of source(path).matchAll(/(?:data-photo-icon="|photoIcons\.(?:create|markup)\(')([a-z0-9-]+)["']/g)) keys.add(key);
  }
  assert.ok(keys.has('images') && keys.has('message-circle'));
  for (const key of keys) {
    const svg = icons.create(key);
    assert.equal(svg.tag, 'svg');
    assert.equal(svg.attrs['stroke-linecap'], 'round');
    assert.equal(svg.attrs['stroke-linejoin'], 'round');
    assert.equal(svg.attrs['aria-hidden'], 'true');
    assert.ok(svg.children.at(-1).attrs.d.startsWith('M'), key);
  }
  for (const path of ['access.php', 'admin.php']) {
    for (const [, data] of source(path).matchAll(/<svg [^>]+><path d="([^"]+)"/g)) {
      assert.ok(source('assets/photo-icons.js').includes(`"${data}"`), path + ' uses the same icon paths');
    }
  }
  assert.throws(() => icons.create('__proto__'));
});

test('ガイドとSVGを含む配信用gzipの内容と版番号がアプリ本体と一致する', () => {
  const versions = new Map();
  for (const entry of ['index.html', 'access.php', 'admin.php', 'assets/app.js', 'offline-worker.js']) {
    for (const [, path, version] of source(entry).matchAll(/(assets\/[\w-]+\.(?:css|js))\?v=([\w.-]+)/g)) {
      if (versions.has(path)) assert.equal(version, versions.get(path), entry + ' ' + path);
      versions.set(path, version);
    }
  }
  const rules = source('.htaccess');
  for (const compressed of readdirSync(join(__dirname, '..', 'assets')).filter(name => name.endsWith('.gz'))) {
    const path = 'assets/' + compressed.slice(0, -3);
    assert.deepEqual(gunzipSync(file(path + '.gz')), file(path), path);
    // A packaged optional module can be absent from this edition's entry points.
    if (!versions.has(path)) continue;
    const version = versions.get(path);
    const prefix = 'RewriteCond %{QUERY_STRING} (^|&)v=' + version.replaceAll('.', '\\.') + '(&|$)';
    const rewrite = 'RewriteRule ^' + path.replaceAll('.', '\\.') + '$ ' + path + '.gz [L]';
    assert.ok(rules.includes([prefix, 'RewriteCond %{REQUEST_FILENAME}.gz -f', rewrite].join('\n')), path);
  }
});
