const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('下帯なしの写真を行順に検出し、空き枠や単独の候補を増やさない', () => {
  const detect = vm.runInNewContext(fs.readFileSync(require.resolve('../assets/photo-scan.js'), 'utf8') + '\nrepeatedPhotoFrames');
  const width = 540, height = 720;
  const gray = new Uint8Array(width * height).fill(215);
  const seeds = [];
  for (let i = 0; i < 8; i++) {
    const x = 40 + (i % 3)*155, y = 40 + Math.floor(i/3)*215;
    for (let j = y; j < y+200; j++) gray.fill(155, j*width+x, j*width+x+140);
    seeds.push({ osup: .85, step: .9, q: { tl:{x,y}, tr:{x:x+140,y}, bl:{x,y:y+200}, br:{x:x+140,y:y+200} } });
  }
  assert.equal(detect(seeds.slice(0,1), gray, width, height, 1).length, 0);
  const result = detect(seeds.slice(1).reverse(), gray, width, height, 1);
  assert.equal(result.length, 8);
  result.forEach((q,i) => {
    assert.ok(Math.abs(q.tl.x-seeds[i].q.tl.x) < 5);
    assert.ok(Math.abs(q.tl.y-seeds[i].q.tl.y) < 5);
  });
  assert.equal(detect(seeds, gray.fill(215), width, height, 1).length, 0);
});

test('隣の写真を2段以上たどり、画面から少しはみ出した端の写真も拾う', () => {
  const detect = vm.runInNewContext(fs.readFileSync(require.resolve('../assets/photo-scan.js'), 'utf8') + '\nrepeatedPhotoFrames');
  const width = 640, height = 700;
  const gray = new Uint8Array(width * height).fill(215);
  const cards = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 4; col++) {
      // 左下の1枚だけ左辺が傾き、左下の角が画面から 4px はみ出している
      const edgeCase = col === 0 && row === 2;
      const x = 10 + col*155, y = 15 + row*225;
      for (let j = y; j < y+200; j++) {
        const left = edgeCase ? Math.round(10 - 14*(j-y)/200) : x;
        for (let i = Math.max(0, left); i < x+140; i++) gray[j*width+i] = 155;
      }
      cards.push({ x, y });
    }
  }
  const seed = ({ x, y }) => ({ osup: .85, step: .9, q: { tl:{x,y}, tr:{x:x+140,y}, bl:{x,y:y+200}, br:{x:x+140,y:y+200} } });
  // 輪郭から取れたのは下の段の右2枚だけ、という状況
  const result = detect([seed(cards[10]), seed(cards[11])], gray, width, height, 1);
  assert.equal(result.length, 12);
  assert.ok(result[8].bl.x >= 0 && result[8].bl.x < 3, `bl: ${result[8].bl.x}`);
  result.forEach((q, i) => {
    assert.ok(Math.abs(q.tl.x - cards[i].x) < 6, `${i}: ${q.tl.x}`);
    assert.ok(Math.abs(q.tl.y - cards[i].y) < 6, `${i}: ${q.tl.y}`);
  });
});
