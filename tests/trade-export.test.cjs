'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

// Keep the pagination checks independent of OS fonts. Record what is painted, including
// coordinates so a too-long row or a footer outside the exported image fails the test.
function compose(options) {
  function canvas() {
    const labels = [], images = [];
    let scale = 1;
    const ctx = {
      beginPath() {}, fill() {}, arcTo() {}, closePath() {}, clip() {}, moveTo() {},
      save() {}, restore() {}, translate() {}, rotate() {}, bezierCurveTo() {}, quadraticCurveTo() {},
      scale(value) { scale = value; },
      createLinearGradient: () => ({ addColorStop() {} }),
      measureText(text) { return { width: [...text].length * parseInt(ctx.font.split(' ')[1]) }; },
      fillText(value, x, y) {
        assert.ok(x >= 0 && y > 0 && x * scale < out.width && y * scale < out.height, String(value));
        labels.push(String(value));
      },
      drawImage(image) { images.push(image.id); },
      fillRect(x, y, width, height) {
        assert.ok((x + width) * scale <= out.width && (y + height) * scale <= out.height);
      },
    };
    const out = { getContext: () => ctx, labels, images };
    return out;
  }
  const generate = runInNewContext(readFileSync(require.resolve('../assets/trade-export.js'), 'utf8') + '\ntradeExportPages', {
    document: { createElement: canvas }, getComputedStyle: () => ({ fontFamily: 'sans-serif' }),
  });
  return Array.from(generate({ mode: 'member', theme: 'sakura', side: 'both', photos: new Map(),
    conditions: '', handoff: '郵送', ...options }), render => render());
}

const poses = ['ヨリ', 'チュウ', '座り', 'ヒキ', 'アップ', '全身', '手繋ぎ'];
const cards = Array.from({ length: 30 }, (_, i) => ({
  catalog_id: i + 1, member_name: 'メンバー' + Math.floor(i / 5), kind_name: '長い衣装名'.repeat(5) + i,
  pose: poses[i % poses.length], quantity: 99, priority: true,
}));
const listing = {
  give: cards, want: cards.map(c => ({ ...c, catalog_id: c.catalog_id + 30, quantity: 57 })),
  alias: 'さくら', contact: 'test_photo', note: 'ひとこと欄',
};

test('写真が多くても改ページ後に見出しが付き、各写真と優先マークを一度ずつ描く', () => {
  const photos = new Map(cards.map(c => [c.catalog_id, { id: c.catalog_id, width: 300, height: 410 }]));
  for (const mode of ['member', 'kind']) {
    for (const portrait of [true, false]) {
      const pages = compose({ mode, listing, photos, portrait, includeNote: true, conditions: 'スリーブ付き' });
      assert.ok(pages.length > 1);
      pages.forEach(({ width, height, labels }, i) => {
        assert.equal(width, 2160);
        assert.ok(portrait ? height === 2700 : height <= 3620);
        assert.ok(labels.includes('譲る写真') || labels.includes('求める写真'));
        assert.ok(labels.includes((i + 1) + ' / ' + pages.length));
      });
      const labels = pages.flatMap(page => page.labels);
      assert.equal(labels.filter(s => s === '99').length, 30);
      assert.equal(labels.filter(s => s === '★').length, 30);
      assert.ok(!labels.includes('57'));
      assert.deepEqual(pages.flatMap(page => page.images).sort((a, b) => a - b), [...photos.keys()]);
      assert.ok(pages.at(-1).labels.includes(listing.note));
    }
  }
});

test('プロフィールとQRは選択した時だけ描き、譲・求をそれぞれ単独で書き出せる', () => {
  const avatar = { id: 'avatar', width: 240, height: 240 };
  const give = compose({ listing, avatar, side: 'give' });
  const text = give.flatMap(page => page.labels).join(' ');
  assert.match(text, /譲る写真/);
  assert.doesNotMatch(text, /test_photo|さくら|募集を見る|ひとこと欄|求める写真/);
  assert.deepEqual(give.flatMap(page => page.images), []);
  const want = compose({ listing, avatar, side: 'want', theme: 'night', includeAccount: true,
    code: { size: 25, dark: (r, c) => r === c } });
  for (const { labels, width, images } of want) {
    assert.equal(width, 1080);
    assert.ok(labels.includes('募集を見る'));
    assert.ok(labels.includes('求める写真'));
    assert.ok(labels.includes('@test_photo  さくら'));
    assert.ok(!labels.includes('譲る写真'));
    assert.deepEqual(images, ['avatar']);
  }
});

test('受け渡しの長い日程や会場名を省略したままにしない', () => {
  const handoff = '公演名'.repeat(28) + '　最終日・北口広場';
  const pages = compose({ listing: { ...listing, give: cards.slice(0, 1), want: [] },
    conditions: '交換条件', handoff, portrait: true });
  assert.match(pages.flatMap(page => page.labels).join(''), /最終日・北口広場交換条件/);
});
