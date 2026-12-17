const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { applyPhotoSettings: apply, chooseOutfit } = vm.runInNewContext(
  fs.readFileSync(require.resolve('../assets/add.js'), 'utf8') + '\n({applyPhotoSettings, chooseOutfit})',
  { normalizeJa: s => s.normalize('NFKC') });
const groups = ['甲子','乙子'].map((member_name,i) => ({
  member_name, kind_name: '夏衣装',
  poses: ['ヨリ','ヒキ'].map((pose,j) => ({ pose, catalog_id: 10*i+j+1 })),
}));

test('ポーズのみ・衣装のみ・両方の一括設定で写真別の登録IDと枚数を保持', () => {
  const a = { faceMember: {name:'甲 子'}, qty: 2 }, b = { memberName:'乙子', qty:1 };
  apply([a], '', 'ヨリ', []);
  apply([a,b], '夏衣装', '', groups);
  assert.equal(a.catalogId,1);
  assert.equal(b.catalogId,null);
  apply([a,b], '夏衣装', 'ヒキ', groups);
  assert.deepEqual([a.catalogId,b.catalogId,a.qty,b.qty],[2,12,2,1]);
  apply([b], '', 'ヨリ', []);
  assert.deepEqual([a.catalogId,b.catalogId],[2,11]);
});
test('未選択のメンバーを後から指定でき、不一致時は他の写真も変更しない', () => {
  const a = { scanConflict:true, faceMember:{name:'乙子'} };
  apply([a], '夏衣装', 'ヒキ', groups);
  assert.equal(a.pendingKind,'夏衣装');
  chooseOutfit(a,groups[0]);
  assert.equal(a.catalogId,2);
  const b = { memberName:'対象外' };
  assert.equal(apply([a,b], '夏衣装', 'ヨリ', groups)[0],b);
  assert.equal(apply([a], '', '座り', [])[0],a);
  assert.equal(a.catalogId,2);
});
