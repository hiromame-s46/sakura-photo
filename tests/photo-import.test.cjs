const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

function reader(fetch, requests = []) {
  const read = file => readFileSync(join(__dirname, '../assets', file), 'utf8');
  const normalize = read('core.js').match(/function normalizeJa[^]*?\n}/)[0];
  const api = async path => {
    const query = new URL(path, 'https://example.invalid/').searchParams;
    requests.push(query.get('action'));
    if (query.get('action') === 'members') return { members: [{ id: 1, name: '谷口愛季' }] };
    if (query.get('action') === 'kinds') return { kinds: [{ id: 2, name: '浴衣' }] };
    assert.equal(query.get('action'), 'kind_members');
    return { groups: [{ member_id: 1, kind_id: 2, poses: [{ catalog_id: 3, pose: 'ヨリ' }, { catalog_id: 4, pose: 'ヒキ' }] }] };
  };
  return runInNewContext(normalize + '\n' + read('trade-import.js') +
    '\n({ ...createPhotoTextReader(), formatPhotoText })', { api, fetch, URLSearchParams, uuid: () => 'test-send', withTimeout: () => undefined });
}

test('CSV・TSVと譲求を照合し、同一衣装を一度だけ取得する', async () => {
  const requests = [];
  const { matchImportPost } = reader(undefined, requests);
  const { rows, issues } = await matchImportPost([
    'メンバー,種別,ポーズ,枚数', '"谷口愛季","浴衣","ヨリ",2',
    '谷口愛季\t浴衣\tヨリ\t1', '【求】谷口愛季\t浴衣\tヒキ\t1',
    '谷口愛季,浴衣,ヒキ,0', '谷口愛季,浴衣,ヒキ,2,手入力', '谷口愛季,未知,ヨリ,1'
  ].join('\n'), 'give');
  assert.deepEqual(Array.from(rows, r => [r.side, r.selected, r.quantity]), [['give', 3, 3], ['want', 4, 1]]);
  assert.equal(issues.length, 3);
  assert.equal(requests.filter(action => action === 'kind_members').length, 1);
});

test('通常の見出しと複数ポーズの文面はAIなしで読み取れる', async () => {
  const result = await reader().matchImportPost('【譲】浴衣\n谷口愛季 ヨリ2・ヒキ', 'want');
  assert.deepEqual(Array.from(result.rows, r => [r.side, r.quantity]), [['give', 2], ['give', 1]]);
});

test('Buddies AIの入力上限と出力形式を検証し、不正な応答を取り込まない', async () => {
  let reply = '【譲】谷口愛季\t浴衣\tヒキ\t1';
  let calls = 0;
  const { formatPhotoText } = reader(async (path, opts) => {
    calls++;
    assert.equal(path, 'api/photo-format.php');
    assert.equal(JSON.parse(opts.body).side, 'give');
    return { ok: true, json: async () => ({ formatted: reply }) };
  });
  assert.equal(await formatPhotoText('谷口愛季 浴衣 ヒキ', 'give'), reply);
  await assert.rejects(formatPhotoText('あ'.repeat(6001), 'give'), /6,000/);
  assert.equal(calls, 1);
  reply += '\n説明文';
  await assert.rejects(formatPhotoText('谷口', 'give'), /形式/);
});

const memo = `元凶 MV 青
佐藤　ヨリ　ヒキ　座り

元凶 MV 白
佐藤　チュウ

サンタ　26年
田村　チュウ
中嶋　ヒキ
村井　ヨリ
山下　ヨリ
佐藤　ヨリ　チュウ　ヒキ　座り`;
const names = ['佐藤愛桜', '田村保乃', '中嶋優月', '村井優', '山下瞳月'];
const metadata = {
  members: names.map((name, id) => ({ name, id })),
  kinds: ['「元凶」MV衣装（青衣装）', '「元凶」MV衣装（白衣装）', '2026年 クリスマスサンタ衣装', '2025年 サンタ衣装'].map((name, id) => ({ name, id })),
};

test('省略した見出し・全角空白・複数ポーズを含むメモの12枚を照合する', () => {
  const { cards, issues } = reader().parseImportPost(memo, metadata, 'give');
  assert.equal(issues.length, 0);
  assert.equal(cards.length, 12);
  assert.deepEqual(Array.from(cards, c => c.kind.id), [0,0,0,1,2,2,2,2,2,2,2,2]);
  assert.deepEqual(Array.from(cards.slice(4, 8), c => c.member.name), names.slice(1));
  assert.deepEqual(Array.from(cards.slice(-4), c => c.pose), ['ヨリ', 'チュウ', 'ヒキ', '座り']);
});

test('未登録の年・色や同姓の候補は勝手に補完しない', () => {
  const { cards } = reader().parseImportPost(memo, {
    members: [...metadata.members, { name: '佐藤テスト', id: 10 }],
    kinds: [metadata.kinds[0], metadata.kinds[3]],
  }, 'give');
  assert.equal(cards.length, 12);
  assert.equal(cards[0].member, null);
  assert.equal(cards[3].kind, null);
  assert.equal(cards[4].kind, null);
});
