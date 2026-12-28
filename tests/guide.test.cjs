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
function guide({ ios = false, layout = false, seen = new Map() } = {}) {
  const nodes = new Map();
  const get = key => {
    if (!nodes.has(key)) {
      const node = Object.assign(new EventTarget(), {
        dataset: {}, classList: { toggle() {}, remove() {} }, focus() {},
        getAttribute: name => node[name], setAttribute: (name, value) => { node[name] = value; },
        showModal() { this.open = true; },
        close() { this.open = false; this.dispatchEvent(new Event('close')); },
      });
      nodes.set(key, node);
    }
    return nodes.get(key);
  };
  const context = {
    $: get, $$: () => [], document: Object.assign(new EventTarget(), { querySelector: () => null }),
    navigator: { userAgent: ios ? 'iPhone' : 'desktop' }, matchMedia: () => ({ matches: false }),
    storageGet: key => seen.get(key), storageSet: (key, value) => seen.set(key, value),
    state: { user: { id: 2 } }, photosOffline: false, hasPhotoDrive: () => false, refreshPhotoIcons() {},
  };
  if (layout) {
    context.collectionLayout = () => context.collection;
    context.mountLayoutChoice = (host, change) => { host.select = () => { context.collection = true; change(); }; };
  }
  runInNewContext(source('assets/guide.js'), context);
  context.maybeShowPhotoGuide();
  return { get, context, dialog: get('#photo-guide'), next: () => get('#guide-next').onclick() };
}

test('初回ガイドの練習は所持データに触れず、スキップ後も設定から再表示できる', () => {
  const { get, context, dialog, next } = guide();
  assert.equal(dialog.dataset.scene, 'welcome');
  next();
  assert.equal(dialog.dataset.scene, 'collection');
  get('#guide-try').onclick();
  assert.match(get('#guide-count').textContent, /4 \/ 4/);
  get('#guide-try').onclick();
  assert.match(get('#guide-count').textContent, /3 \/ 4/);
  get('#guide-prev').onclick();
  get('#guide-skip').onclick();
  context.maybeShowPhotoGuide();
  assert.equal(dialog.open, false);
  context.openPhotoGuide();
  assert.equal(dialog.open, true);
  for (const scene of ['collection', 'scan', 'trade', 'drive']) {
    next();
    assert.equal(dialog.dataset.scene, scene);
  }
  next();
  assert.equal(dialog.open, false);
  context.state.user.id++;
  context.maybeShowPhotoGuide();
  assert.equal(dialog.open, true);
});

test('タブ選択のある版で所持管理中心を選ぶと、交換を飛ばしてiPhone用の手順に進む', () => {
  const { get, dialog, next } = guide({ ios: true, layout: true });
  next();
  assert.equal(dialog.dataset.scene, 'layout');
  get('#guide-layout').select();
  for (const scene of ['collection', 'scan', 'drive', 'ios']) {
    next();
    assert.equal(dialog.dataset.scene, scene);
  }
  const progress = get('#guide-progress');
  assert.equal(progress.value, progress.max);
  next();
  assert.equal(dialog.open, false);
});

test('以前のガイドを見た端末でも公開コメント版を一度だけ案内する', () => {
  const seen = new Map([['pv_guide_seen_2', '1'], ['pv_lp_seen', '1']]);
  const { dialog } = guide({ seen });
  assert.equal(dialog.open, true);
  dialog.close();
  assert.ok(!guide({ seen }).dialog.open);
});

test('カメラの本体と写真のSVGがオフラインでも同じURLで使える', () => {
  const css = source('assets/app.css');
  const worker = source('offline-worker.js');
  for (const name of ['camera', 'print', 'pattern']) {
    const path = 'guide/' + name + '.svg';
    const url = css.split("url('" + path)[1]?.split("'")[0];
    assert.ok(url?.startsWith('?v='));
    assert.ok(worker.includes('assets/' + path + url));
    assert.match(source('assets/' + path), /^<svg /);
  }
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
