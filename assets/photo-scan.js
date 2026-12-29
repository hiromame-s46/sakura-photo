function loadImg(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
}
/* ============ 自動切り取り（生写真の矩形検出＋台形補正） ============ */
let _scanner = null; // OpenCV 読込状態: 'ok' / 'failed'
let _scannerFailedAt = 0; // 直近の読込失敗時刻（失敗を固定化しないための再試行用）
function loadScript(src, timeoutMs = 12000) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    const timer = setTimeout(() => {
      s.remove();
      rej(new Error('opencv_timeout'));
    }, timeoutMs);
    s.src = src;
    s.onload = () => { clearTimeout(timer); res(); };
    s.onerror = () => { clearTimeout(timer); rej(new Error('opencv_load')); };
    document.head.appendChild(s);
  });
}
let _scannerPromise = null; // 読込中は同じ試行に相乗りする（多重ダウンロード防止）
async function ensureScanner(opts = {}) {
  if (_scanner === 'ok') return true;
  if (_scannerPromise) return _scannerPromise;
  /* 一時的な読込失敗で切り抜きがセッション中ずっと止まらないよう、
     失敗から30秒たったら次の画像で再試行する。
     ただし利用者が明示的に検出を求めた場合（force）はクールダウンを待たない */
  if (!opts.force && _scanner === 'failed' && Date.now() - _scannerFailedAt < 30000) return false;
  _scannerPromise = (async () => {
    try {
      if (!window.cv) {
        /* 約10MBあるため、外部CDNの遅延・失敗で切り取り全体が止まらないよう
           自サイト配信を優先し、失敗した場合だけCDNへ切り替える */
        try { await loadScript('assets/vendor/opencv.js?v=4.8.0', 60000); }
        catch { await loadScript('https://docs.opencv.org/4.8.0/opencv.js', 60000); }
        // OpenCV の初期化完了を待つ（cv.Mat が使えるまでポーリング）
        const t0 = Date.now();
        while (!(window.cv && window.cv.Mat)) {
          if (Date.now() - t0 > 30000) throw new Error('opencv_timeout');
          await new Promise(r => setTimeout(r, 150));
        }
      }
      _scanner = 'ok';
      return true;
    } catch {
      _scanner = 'failed';
      _scannerFailedAt = Date.now();
      return false;
    } finally { _scannerPromise = null; }
  })();
  return _scannerPromise;
}
/* ============ 自動切り取り v3（生写真の矩形検出＋台形補正） ============
   生写真は 89×127mm（比率 0.70）。輪郭から四角形の候補を集め、
   面積・比率・矩形度で採点し、確信が持てる場合だけ自動で切り取る。
   確信がなければ切り取らず、確認画面で四隅を手動調整できる。 */
function orderQuad(pts) {
  const bySum = [...pts].sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const byDiff = [...pts].sort((a, b) => (a.x - a.y) - (b.x - b.y));
  return { tl: bySum[0], br: bySum[3], tr: byDiff[3], bl: byDiff[0] };
}
function quadInfo(q, W, H) {
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const wTop = dist(q.tl, q.tr), wBot = dist(q.bl, q.br);
  const hL = dist(q.tl, q.bl), hR = dist(q.tr, q.br);
  const w = (wTop + wBot) / 2, h = (hL + hR) / 2;
  let area = 0; const arr = [q.tl, q.tr, q.br, q.bl];
  for (let i = 0; i < 4; i++) { const a = arr[i], b = arr[(i + 1) % 4]; area += a.x * b.y - b.x * a.y; }
  return {
    w, h, areaRatio: Math.abs(area / 2) / (W * H), aspect: w / Math.max(1, h),
    rect: Math.min(wTop, wBot) / Math.max(wTop, wBot) * Math.min(hL, hR) / Math.max(hL, hR),
  };
}
function scoreQuad(info) {
  if (info.areaRatio < 0.15 || info.areaRatio > 0.985) return 0;
  const areaScore = info.areaRatio < 0.35 ? 0.4 + (info.areaRatio - 0.15) * 2 : 1;
  const aspectScore = Math.exp(-Math.pow(Math.log(info.aspect / 0.70), 2) / (2 * 0.22 * 0.22));
  return areaScore * aspectScore * info.rect;
}
/* 小さいカード用スコア: 複数枚並んだ写真では1枚の面積比が 0.02–0.1 程度になる。
   下限を下げた分、採否は後の検証（辺サポート・下帯ライン）で厳しく見る。 */
function scoreQuadMulti(info) {
  if (info.areaRatio < 0.02 || info.areaRatio > 0.32) return 0;
  const areaScore = info.areaRatio < 0.12 ? 0.4 + (info.areaRatio - 0.02) * 6 : 1;
  const aspectScore = Math.exp(-Math.pow(Math.log(info.aspect / 0.70), 2) / (2 * 0.22 * 0.22));
  return areaScore * aspectScore * info.rect;
}
function collectQuads2(edge, scale, W, H, candidates, scorer = scoreQuad, limit = 40) {
  const cv = window.cv;
  const contours = new cv.MatVector();
  const hier = new cv.Mat();
  cv.findContours(edge, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
  const items = [];
  for (let i = 0; i < contours.size(); i++) items.push([cv.contourArea(contours.get(i)), i]);
  items.sort((a, b) => b[0] - a[0]);
  for (const [, i] of items.slice(0, limit)) {
    const cnt = contours.get(i);
    const peri = cv.arcLength(cnt, true);
    let got4 = false;
    for (const eps of [0.008, 0.015, 0.02, 0.03, 0.04]) {
      const approx = new cv.Mat();
      cv.approxPolyDP(cnt, approx, eps * peri, true);
      if (approx.rows === 4 && cv.isContourConvex(approx)) {
        const d = approx.data32S;
        const pts = [0, 1, 2, 3].map(j => ({ x: d[j * 2] / scale, y: d[j * 2 + 1] / scale }));
        const q = orderQuad(pts);
        const info = quadInfo(q, W, H);
        const score = scorer(info);
        if (score > 0) candidates.push({ q, info, score });
        got4 = true;
      }
      approx.delete();
    }
    if (!got4 && peri > 0) {
      // minAreaRect の外接矩形（cv.boxPoints は OpenCV.js ビルドに無いので手計算）
      const rect = cv.minAreaRect(cnt);
      const th = rect.angle * Math.PI / 180;
      const ux = Math.cos(th), uy = Math.sin(th);
      const hw = rect.size.width / 2, hh = rect.size.height / 2;
      const pts = [
        { x: rect.center.x - ux * hw - -uy * hh, y: rect.center.y - uy * hw - ux * hh },
        { x: rect.center.x + ux * hw - -uy * hh, y: rect.center.y + uy * hw - ux * hh },
        { x: rect.center.x + ux * hw + -uy * hh, y: rect.center.y + uy * hw + ux * hh },
        { x: rect.center.x - ux * hw + -uy * hh, y: rect.center.y - uy * hw + ux * hh },
      ].map(p => ({ x: p.x / scale, y: p.y / scale }));
      const q = orderQuad(pts);
      const info = quadInfo(q, W, H);
      const score = scorer(info);
      if (score > 0) candidates.push({ q, info, score });
    }
  }
  contours.delete(); hier.delete();
}
/* 下帯（ラベル帯）から写真の種を作る。並んだ写真では外形の輪郭が隣や背景の
   線と繋がって取れないことが多いが、下帯は写真ごとに独立した横長矩形として
   残る。帯の幅と高さの両方から写真サイズ（縦横比 89:127 で固定）を推定し、
   帯が下端にある向きと上端にある向きの2種を候補に入れる。どちらが本物かは
   後の検証（辺サポート・下帯ライン位置）が決める。 */
function collectBandSeeds(edge, scale, W, H, candidates) {
  const cv = window.cv;
  const contours = new cv.MatVector();
  const hier = new cv.Mat();
  cv.findContours(edge, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
  for (let i = 0; i < contours.size(); i++) {
    const cnt = contours.get(i);
    const r = cv.boundingRect(cnt);
    const bwS = r.width, bhS = r.height;
    if (bwS < 60 || bwS / scale > W * 0.82) continue;
    const asp = bwS / Math.max(1, bhS);
    if (asp < 3.8 || asp > 27) continue;
    const fill = cv.contourArea(cnt) / Math.max(1, bwS * bhS);
    if (fill < 0.55) continue;
    const rect = cv.minAreaRect(cnt);
    const th = rect.angle * Math.PI / 180;
    const ux = Math.cos(th), uy = Math.sin(th);
    const hw = rect.size.width / 2, hh = rect.size.height / 2;
    const pts = [
      { x: rect.center.x - ux * hw - -uy * hh, y: rect.center.y - uy * hw - ux * hh },
      { x: rect.center.x + ux * hw - -uy * hh, y: rect.center.y + uy * hw - ux * hh },
      { x: rect.center.x + ux * hw + -uy * hh, y: rect.center.y + uy * hw + ux * hh },
      { x: rect.center.x - ux * hw + -uy * hh, y: rect.center.y - uy * hw + ux * hh },
    ].map(p => ({ x: p.x / scale, y: p.y / scale }));
    const bq = orderQuad(pts);
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const bandW = (dist(bq.tl, bq.tr) + dist(bq.bl, bq.br)) / 2;
    const bandH = (dist(bq.tl, bq.bl) + dist(bq.tr, bq.br)) / 2;
    if (bandW < 70 || bandH < 10) continue;
    const u = { x: (bq.tr.x - bq.tl.x) / (dist(bq.tl, bq.tr) || 1), y: (bq.tr.y - bq.tl.y) / (dist(bq.tl, bq.tr) || 1) };
    const v = { x: (bq.bl.x - bq.tl.x) / (dist(bq.tl, bq.bl) || 1), y: (bq.bl.y - bq.tl.y) / (dist(bq.tl, bq.bl) || 1) };
    const C = { x: (bq.tl.x + bq.tr.x + bq.br.x + bq.bl.x) / 4, y: (bq.tl.y + bq.tr.y + bq.br.y + bq.bl.y) / 4 };
    const ASPECT = 89 / 127;
    /* 帯の輪郭は幅方向に欠けることがある（幅は小さめに出る）が、高さは安定する。
       高さから求めた幅を主にし、幅から求めた値で下限だけ保証する。
       写真同士が密着していると、下帯が横に繋がって1つの長い帯になる。
       その場合は帯の高さから求めた1枚分の幅と比べて何枚分か数え、
       帯の上を等分して写真ごとの種を作る。 */
    const hpFromH = bandH / 0.085;
    const fromH = hpFromH * ASPECT;
    const ratio = bandW / Math.max(1, fromH);
    let parts = 1;
    if (ratio >= 2.5 && ratio < 3.6) parts = 3;
    else if (ratio >= 1.55 && ratio < 2.5) parts = 2;
    if (parts === 1 && bandW > W * 0.5) continue;
    const Wp = Math.min(Math.max(bandW / (0.85 * parts), fromH), fromH * 1.15);
    const Hp = Wp / ASPECT;
    if (Wp < 60 || Wp > W * 0.55) continue;
    for (let pIdx = 0; pIdx < parts; pIdx++) {
      const off = parts === 1 ? 0 : (pIdx - (parts - 1) / 2) * (bandW / parts);
      const Pc = { x: C.x + u.x * off, y: C.y + u.y * off };
      for (const frac of [0.89, 0.11]) {
        const topC = { x: Pc.x - v.x * frac * Hp, y: Pc.y - v.y * frac * Hp };
        const botC = { x: Pc.x + v.x * (1 - frac) * Hp, y: Pc.y + v.y * (1 - frac) * Hp };
        const q = orderQuad([
          { x: topC.x - u.x * Wp / 2, y: topC.y - u.y * Wp / 2 },
          { x: topC.x + u.x * Wp / 2, y: topC.y + u.y * Wp / 2 },
          { x: botC.x + u.x * Wp / 2, y: botC.y + u.y * Wp / 2 },
          { x: botC.x - u.x * Wp / 2, y: botC.y - u.y * Wp / 2 },
        ]);
        const info = quadInfo(q, W, H);
        const score = scoreQuadMulti(info);
        if (score >= 0.3) candidates.push({ q, info, score, band: true });
      }
    }
  }
  contours.delete(); hier.delete();
}
function quadArr(q) { return [q.tl, q.tr, q.br, q.bl]; }
function dedupeQuads(cands, tol = 7) {
  const out = [];
  for (const c of [...cands].sort((a, b) => b.score - a.score)) {
    const a = quadArr(c.q);
    let dup = false;
    for (const o of out) {
      const b = quadArr(o.q);
      if (Math.max(...a.map((p, i) => Math.max(Math.abs(p.x - b[i].x), Math.abs(p.y - b[i].y)))) < tol) { dup = true; break; }
    }
    if (!dup) out.push(c);
  }
  return out;
}
/** 辺の向きまで見たサポート率: 辺に沿って、勾配が辺に垂直な輪郭画素がどれだけ続くか */
function orientedSupport(gx, gy, mag, qS, W, H) {
  let ok = 0, total = 0;
  const N = 56;
  for (let s = 0; s < 4; s++) {
    const a = qS[s], b = qS[(s + 1) % 4];
    const abx = b.x - a.x, aby = b.y - a.y;
    const L = Math.hypot(abx, aby);
    if (L < 8) continue;
    const nx = -aby / L, ny = abx / L;
    for (let i = 0; i < N; i++) {
      const t = 0.05 + 0.9 * (i / (N - 1));
      const cx = Math.min(Math.max(Math.round(a.x + abx * t), 3), W - 4);
      const cy = Math.min(Math.max(Math.round(a.y + aby * t), 3), H - 4);
      total++;
      let best = -1, bgx = 0, bgy = 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const idx = (cy + dy) * W + (cx + dx);
        if (mag[idx] > best) { best = mag[idx]; bgx = gx[idx]; bgy = gy[idx]; }
      }
      if (best < 30) continue;
      if (Math.abs((bgx / best) * nx + (bgy / best) * ny) >= 0.7) ok++;
    }
  }
  return total ? ok / total : 0;
}
/** 辺の内側と外側の明暗ステップ（本物の境界は段差が続く） */
function stepScore(grayData, qS, W, H) {
  const center = qS.reduce((p, c) => ({ x: p.x + c.x / 4, y: p.y + c.y / 4 }), { x: 0, y: 0 });
  const sideSteps = [];
  const N = 40;
  const sample = (x, y) => {
    x = Math.min(Math.max(x, 1), W - 2); y = Math.min(Math.max(y, 1), H - 2);
    let s = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += grayData[(y + dy) * W + (x + dx)];
    return s / 9;
  };
  for (let s = 0; s < 4; s++) {
    const a = qS[s], b = qS[(s + 1) % 4];
    const abx = b.x - a.x, aby = b.y - a.y;
    const L = Math.hypot(abx, aby);
    if (L < 8) continue;
    let nx = -aby / L, ny = abx / L;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if ((center.x - mx) * nx + (center.y - my) * ny < 0) { nx = -nx; ny = -ny; }
    const diffs = [];
    for (let i = 0; i < N; i++) {
      const t = 0.08 + 0.84 * (i / (N - 1));
      const px = a.x + abx * t, py = a.y + aby * t;
      const inn = sample(Math.round(px + nx * 5), Math.round(py + ny * 5));
      const out = sample(Math.round(px - nx * 5), Math.round(py - ny * 5));
      diffs.push(Math.abs(inn - out));
    }
    diffs.sort((x, y) => x - y);
    sideSteps.push(diffs[Math.floor(diffs.length / 2)]);
  }
  if (!sideSteps.length) return 0;
  sideSteps.sort((x, y) => x - y);
  return Math.min(1, Math.max(0, sideSteps[Math.floor(sideSteps.length / 2)] / 25));
}
/** ワープ後の下帯ライン位置チェック（生写真の下帯は下部 0.80–0.965 に来る） */
function stripLineScore(srcCanvas, q) {
  try {
    const w = warpCard(srcCanvas, q, 356, 508);
    const ctx = w.getContext('2d');
    const img = ctx.getImageData(0, 0, 356, 508).data;
    const prof = new Float32Array(508);
    for (let y = 0; y < 508; y++) {
      let s = 0;
      const yA = Math.min(507, y + 3) * 356, yB = Math.max(0, y - 3) * 356;
      for (let x = 0; x < 356; x += 2) {
        const ga = img[(yA + x) * 4], gb = img[(yB + x) * 4];
        s += Math.abs(ga - gb);
      }
      prof[y] = s / 178;
    }
    let peak = 0, yStar = 0;
    for (let y = Math.floor(508 * 0.55); y < Math.floor(508 * 0.98); y++) {
      if (prof[y] > peak) { peak = prof[y]; yStar = y; }
    }
    const base = Math.min(1, peak / 30);
    const rel = yStar / 508;
    return (rel >= 0.80 && rel <= 0.965) ? base : base * 0.25;
  } catch { return 0; }
}
/** ワープ後の下帯が「上下ラインの組」として正しい位置に収まっているか。
   下端が帯の下ラインに吸着した四隅では、下ラインが枠の下端に来て組にならない。
   判定できない場合は true（精緻化を妨げない）。 */
function stripPairOk(srcCanvas, q) {
  try {
    const w = warpCard(srcCanvas, q, 356, 508);
    const ctx = w.getContext('2d');
    const img = ctx.getImageData(0, 0, 356, 508).data;
    const prof = new Float32Array(508);
    for (let y = 0; y < 508; y++) {
      let s = 0;
      const yA = Math.min(507, y + 3) * 356, yB = Math.max(0, y - 3) * 356;
      for (let x = 0; x < 356; x += 2) {
        const ga = img[(yA + x) * 4], gb = img[(yB + x) * 4];
        s += Math.abs(ga - gb);
      }
      prof[y] = s / 178;
    }
    const peakIn = (r0, r1) => {
      let p = 0;
      for (let y = Math.floor(508 * r0); y <= Math.floor(508 * r1); y++) p = Math.max(p, prof[y]);
      return p;
    };
    const top = peakIn(0.79, 0.915);
    const bot = peakIn(0.92, 0.99);
    return top >= 12 && bot >= top * 0.4;
  } catch { return true; }
}
/** 選ばれた四隅を、元解像度の輪郭で精緻化する。
   辺ごとに「辺と平行な輪郭点の符号付き距離ヒストグラム」から候補線を引き、
   方向は検出済みの辺の向きに固定して位置だけを合わせる（角度の暴れを防ぐ）。
   候補は元の四隅と一緒に、勾配の向きまで見る検証スコアで競わせ、
   元より良い場合だけ採用するので、精緻化で悪化することはない。 */
function refineQuad(fullMat, qObj) {
  const cv = window.cv;
  const W = fullMat.cols, H = fullMat.rows;
  const q = quadArr(qObj).map(p => ({ x: p.x, y: p.y }));
  const pad = 190;
  const x0 = Math.max(0, Math.floor(Math.min(...q.map(p => p.x))) - pad);
  const x1 = Math.min(W, Math.ceil(Math.max(...q.map(p => p.x))) + pad);
  const y0 = Math.max(0, Math.floor(Math.min(...q.map(p => p.y))) - pad);
  const y1 = Math.min(H, Math.ceil(Math.max(...q.map(p => p.y))) + pad);
  let roi = null, gray = null, edge = null, gxM = null, gyM = null;
  try {
    roi = fullMat.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
    gray = new cv.Mat();
    cv.cvtColor(roi, gray, cv.COLOR_RGBA2GRAY);
    cv.medianBlur(gray, gray, 3);
    edge = new cv.Mat();
    cv.Canny(gray, edge, 35, 105);
    const d = edge.data, RW = edge.cols, RH = edge.rows;
    const pts = [];
    for (let y = 0; y < RH; y++) for (let x = 0; x < RW; x++) {
      if (d[y * RW + x]) pts.push([x + x0, y + y0]);
    }
    if (pts.length < 80) return qObj;
    /* 検証用: ROI の勾配（座標は元画像系にそろえる） */
    gxM = new cv.Mat(); gyM = new cv.Mat();
    cv.Sobel(gray, gxM, cv.CV_32F, 1, 0, 3);
    cv.Sobel(gray, gyM, cv.CV_32F, 0, 1, 3);
    const gxA = gxM.data32F, gyA = gyM.data32F;
    const mag = new Float32Array(RW * RH);
    for (let i = 0; i < mag.length; i++) mag[i] = Math.hypot(gxA[i], gyA[i]);
    const gxS = new Float32Array(W * H), gyS = new Float32Array(W * H), magS = new Float32Array(W * H);
    for (let y = 0; y < RH; y++) for (let x = 0; x < RW; x++) {
      const si = y * RW + x, di = (y + y0) * W + (x + x0);
      gxS[di] = gxA[si]; gyS[di] = gyA[si]; magS[di] = mag[si];
    }
    const grayDataF = gray.data;
    const sampleGray = (x, y) => {
      const lx = Math.min(Math.max(Math.round(x - x0), 1), RW - 2);
      const ly = Math.min(Math.max(Math.round(y - y0), 1), RH - 2);
      return grayDataF[ly * RW + lx];
    };
    /* 辺の内側 5px が白フチ（明るい）かを見る。内側の写真境界に吸着した四隅は
       ここが写真の色になるので減点される */
    const brightInside = qq => {
      const arr = quadArr(qq);
      const cen = arr.reduce((p, c) => ({ x: p.x + c.x / 4, y: p.y + c.y / 4 }), { x: 0, y: 0 });
      let bright = 0, total = 0;
      for (let s = 0; s < 4; s++) {
        const a = arr[s], b = arr[(s + 1) % 4];
        const abx = b.x - a.x, aby = b.y - a.y;
        const L = Math.hypot(abx, aby);
        if (L < 8) continue;
        let nx = -aby / L, ny = abx / L;
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        if ((cen.x - mx) * nx + (cen.y - my) * ny < 0) { nx = -nx; ny = -ny; }
        for (let i = 0; i < 24; i++) {
          const t = 0.08 + 0.84 * (i / 23);
          total++;
          if (sampleGray(a.x + abx * t + nx * 5, a.y + aby * t + ny * 5) > 200) bright++;
        }
      }
      return total ? bright / total : 0;
    };
    const verify = qq => orientedSupport(gxS, gyS, magS, quadArr(qq), W, H) * (0.55 + 0.45 * brightInside(qq));
    const baseScore = verify(qObj);

    const BAND = 30, BIN = 2, NB = Math.ceil(BAND * 2 / BIN);
    /* 辺 s の平行線ピーク一覧（{center, cnt}）を返す */
    const sidePeaks = (a, b) => {
      const abx = b.x - a.x, aby = b.y - a.y;
      const L = Math.hypot(abx, aby);
      if (L < 10) return null;
      const ux = abx / L, uy = aby / L, nx = -uy, ny = ux;
      const cand = [];
      const candPts = [];
      for (const [px, py] of pts) {
        const rx = px - a.x, ry = py - a.y;
        const along = rx * ux + ry * uy;
        if (along < L * 0.10 || along > L * 0.90) continue;
        const dist = rx * nx + ry * ny;
        if (Math.abs(dist) <= BAND) { cand.push(dist); candPts.push([px, py, dist]); }
      }
      if (cand.length < 12) return null;
      const hist = new Float32Array(NB);
      for (const dist of cand) hist[Math.min(NB - 1, Math.max(0, Math.floor((dist + BAND) / BIN)))]++;
      const smooth = new Float32Array(NB);
      for (let i = 0; i < NB; i++) smooth[i] = (hist[i - 1] || 0) + hist[i] * 2 + (hist[i + 1] || 0);
      const peaks = [];
      for (let i = 0; i < NB; i++) {
        if (!smooth[i]) continue;
        if (smooth[i] < (smooth[i - 1] || 0) || smooth[i] < (smooth[i + 1] || 0)) continue;
        const center = -BAND + (i + 0.5) * BIN;
        const cnt = cand.reduce((acc, dist) => acc + (Math.abs(dist - center) <= 2.6 ? 1 : 0), 0);
        if (cnt >= 10) peaks.push({ center, cnt });
      }
      if (!peaks.length) return null;
      return { peaks, ux, uy, nx, ny, L, candPts };
    };
    const origLine = (a, b) => {
      const abx = b.x - a.x, aby = b.y - a.y;
      const L = Math.hypot(abx, aby) || 1;
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, vx: abx / L, vy: aby / L };
    };
    const buildVariant = pickFn => {
      const lines = [];
      for (let s = 0; s < 4; s++) {
        const a = q[s], b = q[(s + 1) % 4];
        const sp = sidePeaks(a, b);
        const center = sp ? pickFn(sp, a, b, s) : null;
        if (!sp || center === null) { lines.push(origLine(a, b)); continue; }
        lines.push({
          x: (a.x + b.x) / 2 + sp.nx * center, y: (a.y + b.y) / 2 + sp.ny * center,
          vx: sp.ux, vy: sp.uy,
        });
      }
      const corners = [];
      for (let s = 0; s < 4; s++) {
        const l1 = lines[(s + 3) % 4], l2 = lines[s];
        const det = l1.vx * -l2.vy - (-l2.vx) * l1.vy;
        if (Math.abs(det) < 1e-6) return null;
        const t = ((l2.x - l1.x) * -l2.vy - (-l2.vx) * (l2.y - l1.y)) / det;
        corners.push({ x: l1.x + l1.vx * t, y: l1.y + l1.vy * t });
      }
      const rq = orderQuad(corners);
      const ra = quadArr(rq);
      for (let i = 0; i < 4; i++) {
        if (Math.hypot(ra[i].x - q[i].x, ra[i].y - q[i].y) > 64) return null;
      }
      const info = quadInfo(rq, W, H);
      if (info.aspect < 0.45 || info.aspect > 1.05) return null;
      if (info.areaRatio < 0.04 || info.areaRatio > 0.99) return null;
      return rq;
    };
    const pickNear = sp => {
      let best = null;
      for (const p of sp.peaks) {
        const score = p.cnt * (1 - Math.abs(p.center) / 72);
        if (!best || score > best.score) best = { score, center: p.center };
      }
      return best ? best.center : null;
    };
    const pickOuter = (sp, a, b) => {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const cxq = (q[0].x + q[1].x + q[2].x + q[3].x) / 4 - mx;
      const cyq = (q[0].y + q[1].y + q[2].y + q[3].y) / 4 - my;
      const inward = (cxq * sp.nx + cyq * sp.ny) >= 0 ? 1 : -1;
      const maxCnt = Math.max(...sp.peaks.map(p => p.cnt));
      const eligible = sp.peaks.filter(p => p.cnt >= maxCnt * 0.55);
      eligible.sort((p1, p2) => (p2.center * -inward) - (p1.center * -inward) || p2.cnt - p1.cnt);
      return eligible.length ? eligible[0].center : null;
    };
    /* 2本の平行線が「白フチの両端」なら、外側がカードの縁 */
    const pickBorder = (sp, a, b) => {
      if (sp.peaks.length < 2) return null;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const cxq = (q[0].x + q[1].x + q[2].x + q[3].x) / 4 - mx;
      const cyq = (q[0].y + q[1].y + q[2].y + q[3].y) / 4 - my;
      const inward = (cxq * sp.nx + cyq * sp.ny) >= 0 ? 1 : -1;
      const sorted = [...sp.peaks].sort((p1, p2) => p1.center - p2.center);
      for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
        const sep = Math.abs(sorted[j].center - sorted[i].center);
        if (sep < 10 || sep > 44) continue;
        const mid = (sorted[i].center + sorted[j].center) / 2;
        let sum = 0, n = 0;
        for (let t = 0.15; t <= 0.85; t += 0.1) {
          sum += sampleGray(a.x + (b.x - a.x) * t + sp.nx * mid, a.y + (b.y - a.y) * t + sp.ny * mid);
          n++;
        }
        if (n && sum / n > 205) {
          const outer = inward > 0 ? Math.min(sorted[i].center, sorted[j].center) : Math.max(sorted[i].center, sorted[j].center);
          return outer;
        }
      }
      return null;
    };
    const pickBorderOrNear = (sp, a, b) => {
      const c = pickBorder(sp, a, b);
      return c !== null ? c : pickNear(sp);
    };
    const buildVariantTLS = pickFn => {
      const lines = [];
      for (let s = 0; s < 4; s++) {
        const a = q[s], b = q[(s + 1) % 4];
        const sp = sidePeaks(a, b);
        const center = sp ? pickFn(sp, a, b, s) : null;
        if (!sp || center === null) { lines.push(origLine(a, b)); continue; }
        let sel = sp.candPts.filter(([, , dist]) => Math.abs(dist - center) <= 2.6);
        if (sel.length < 10) { lines.push(origLine(a, b)); continue; }
        let line = null;
        for (let pass = 0; pass < 2; pass++) {
          let mx = 0, my = 0;
          for (const [px, py] of sel) { mx += px; my += py; }
          mx /= sel.length; my /= sel.length;
          let cxx = 0, cxy = 0, cyy = 0;
          for (const [px, py] of sel) { const dx = px - mx, dy = py - my; cxx += dx * dx; cxy += dx * dy; cyy += dy * dy; }
          const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
          let vx = Math.cos(theta), vy = Math.sin(theta);
          if (vx * sp.ux + vy * sp.uy < 0) { vx = -vx; vy = -vy; }
          /* 角度の変化は ±5° まで */
          const cross = sp.ux * vy - sp.uy * vx;
          const dot = sp.ux * vx + sp.uy * vy;
          let ang = Math.atan2(cross, dot);
          const MAXA = 5 * Math.PI / 180;
          if (Math.abs(ang) > MAXA) {
            ang = Math.sign(ang) * MAXA;
            const ca = Math.cos(ang), sa = Math.sin(ang);
            vx = sp.ux * ca - sp.uy * sa; vy = sp.ux * sa + sp.uy * ca;
          }
          line = { x: mx, y: my, vx, vy };
          if (pass === 0) {
            const lnx = -vy, lny = vx;
            const inl = sp.candPts.filter(([px, py]) => Math.abs((px - mx) * lnx + (py - my) * lny) <= 3);
            if (inl.length >= 10) sel = inl; else break;
          }
        }
        lines.push(line);
      }
      const corners = [];
      for (let s = 0; s < 4; s++) {
        const l1 = lines[(s + 3) % 4], l2 = lines[s];
        const det = l1.vx * -l2.vy - (-l2.vx) * l1.vy;
        if (Math.abs(det) < 1e-6) return null;
        const t = ((l2.x - l1.x) * -l2.vy - (-l2.vx) * (l2.y - l1.y)) / det;
        corners.push({ x: l1.x + l1.vx * t, y: l1.y + l1.vy * t });
      }
      const rq = orderQuad(corners);
      const ra = quadArr(rq);
      for (let i = 0; i < 4; i++) {
        if (Math.hypot(ra[i].x - q[i].x, ra[i].y - q[i].y) > 64) return null;
      }
      const info = quadInfo(rq, W, H);
      if (info.aspect < 0.45 || info.aspect > 1.05) return null;
      if (info.areaRatio < 0.04 || info.areaRatio > 0.99) return null;
      return rq;
    };
    let bestQ = null, bestScore = baseScore;
    for (const pick of [pickBorderOrNear, pickNear, pickOuter]) {
      const v = buildVariant(pick);
      if (!v) continue;
      const sc = verify(v);
      if (sc > bestScore + 0.01) { bestScore = sc; bestQ = v; }
    }
    for (const pick of [pickBorderOrNear, pickNear]) {
      const v = buildVariantTLS(pick);
      if (!v) continue;
      const sc = verify(v);
      if (sc > bestScore + 0.01) { bestScore = sc; bestQ = v; }
    }
    /* 縦横比からの辺の復元: 生写真の縦横比（89:127）は固定なので、
       1辺だけ輪郭が弱くて大きく外れている場合、その辺を反対辺と縦横比から作り直す。
       白背景に白フチで上辺が見えないケースの対策。採用は検証スコア次第。 */
    const ASPECT = 89 / 127;
    const buildAspectVariant = (baseQ, sBad) => {
      const bq = quadArr(baseQ);
      const lines = [];
      for (let s = 0; s < 4; s++) {
        const a = bq[s], b = bq[(s + 1) % 4];
        const abx = b.x - a.x, aby = b.y - a.y;
        const L = Math.hypot(abx, aby) || 1;
        lines.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, vx: abx / L, vy: aby / L, len: L });
      }
      const opp = lines[(sBad + 2) % 4];
      const prev = lines[(sBad + 3) % 4], next = lines[(sBad + 1) % 4];
      let tx = prev.vx - next.vx, ty = prev.vy - next.vy;
      const tl2 = Math.hypot(tx, ty);
      if (tl2 < 0.5) return null;
      tx /= tl2; ty /= tl2;
      const pairLen = (lines[sBad].len + opp.len) / 2;
      const dist = (sBad % 2 === 0) ? pairLen / ASPECT : pairLen * ASPECT;
      lines[sBad] = { x: opp.x + tx * dist, y: opp.y + ty * dist, vx: opp.vx, vy: opp.vy, len: opp.len };
      const corners = [];
      for (let s = 0; s < 4; s++) {
        const l1 = lines[(s + 3) % 4], l2 = lines[s];
        const det = l1.vx * -l2.vy - (-l2.vx) * l1.vy;
        if (Math.abs(det) < 1e-6) return null;
        const t = ((l2.x - l1.x) * -l2.vy - (-l2.vx) * (l2.y - l1.y)) / det;
        corners.push({ x: l1.x + l1.vx * t, y: l1.y + l1.vy * t });
      }
      const rq = orderQuad(corners);
      const ra = quadArr(rq);
      for (let i = 0; i < 4; i++) {
        if (Math.hypot(ra[i].x - bq[i].x, ra[i].y - bq[i].y) > 180) return null;
      }
      const info = quadInfo(rq, W, H);
      if (Math.abs(info.aspect - ASPECT) > 0.07) return null;
      if (info.areaRatio < 0.04 || info.areaRatio > 0.99) return null;
      return rq;
    };
    const aspectBases = bestQ ? [qObj, bestQ] : [qObj];
    for (const base of aspectBases) {
      const bInfo = quadInfo(base, W, H);
      const dev = Math.abs(bInfo.aspect - ASPECT);
      if (dev < 0.045) continue;
      if (dev > 0.10) {
        /* 縦横比が物理的にあり得ないほど外れている場合は、勾配の強さではなく
           「作り直した辺の内側が白フチか」で復元先を決める */
        const brightSide = (qq, si) => {
          const arr = quadArr(qq);
          const cen = arr.reduce((p, c) => ({ x: p.x + c.x / 4, y: p.y + c.y / 4 }), { x: 0, y: 0 });
          const a = arr[si], b = arr[(si + 1) % 4];
          const abx = b.x - a.x, aby = b.y - a.y;
          const L = Math.hypot(abx, aby);
          if (L < 8) return 0;
          let nx = -aby / L, ny = abx / L;
          const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
          if ((cen.x - mx) * nx + (cen.y - my) * ny < 0) { nx = -nx; ny = -ny; }
          let bright = 0;
          for (let i = 0; i < 24; i++) {
            const t = 0.08 + 0.84 * (i / 23);
            if (sampleGray(a.x + abx * t + nx * 6, a.y + aby * t + ny * 6) > 200) bright++;
          }
          return bright / 24;
        };
        const baseBI = brightInside(base);
        const baseVerify = verify(base);
        let biBest = null, biVal = baseBI;
        for (let sBad = 0; sBad < 4; sBad++) {
          const v = buildAspectVariant(base, sBad);
          if (!v) continue;
          if (brightSide(v, sBad) < 0.88) continue;
          if (verify(v) < baseVerify * 0.6) continue;
          const bi = brightInside(v);
          if (bi > biVal) { biVal = bi; biBest = v; }
        }
        if (biBest && biVal > baseBI + 0.03) {
          const sc = verify(biBest);
          if (sc > bestScore) { bestScore = sc; bestQ = biBest; }
          continue;
        }
      }
      for (let sBad = 0; sBad < 4; sBad++) {
        const v = buildAspectVariant(base, sBad);
        if (!v) continue;
        const sc = verify(v);
        if (sc > bestScore + 0.01) { bestScore = sc; bestQ = v; }
      }
    }
    return bestQ || qObj;
  } catch { return qObj; }
  finally {
    [roi, gray, edge, gxM, gyM].forEach(m => { try { m && m.delete(); } catch {} });
  }
}
/** フレームいっぱいに写った1枚の検出。写真の縁が画面の縁と一致すると輪郭が
    取れず、写真内部の模様（人物の輪郭など）を四隅と誤認してしまう。
    画面全体をワープし、下帯の上下ラインが「正しい位置に・画面幅いっぱいに・
    強く」あることと、画面の縦横比が生写真（89:127）に近いことを全部確認
    できた場合だけ、画面全体を四隅として返す。机の上の1枚では帯が画面幅
    いっぱいにならないので、この判定が通ることはない。 */
function fullFrameQuad(fullMat, srcCanvas, W, H) {
  const aspect = W / H;
  if (aspect < 0.60 || aspect > 0.82) return null;
  const frame = orderQuad([
    { x: 0, y: 0 }, { x: W - 1, y: 0 }, { x: W - 1, y: H - 1 }, { x: 0, y: H - 1 },
  ]);
  let slant = 0;
  try {
    const w = warpCard(srcCanvas, frame, 356, 508);
    const img = w.getContext('2d').getImageData(0, 0, 356, 508).data;
    const px = (x, y) => img[(Math.min(507, Math.max(0, y)) * 356 + Math.min(355, Math.max(0, x))) * 4];
    /* 帯のラインは写真の傾きの分だけ斜めになる。傾きの候補ごとに
       「その傾きに沿った横ラインの強さ」を測り、一番強い傾きで判定する */
    const profFor = s => {
      const prof = new Float32Array(508);
      for (let y = 0; y < 508; y++) {
        let sum = 0;
        for (let x = 0; x < 356; x += 2) {
          const yy = Math.round(y + s * (x / 356 - 0.5));
          sum += Math.abs(px(x, yy + 3) - px(x, yy - 3));
        }
        prof[y] = sum / 178;
      }
      return prof;
    };
    const argmax = (prof, r0, r1) => {
      let p = -1, yi = -1;
      for (let y = Math.floor(508 * r0); y <= Math.floor(508 * r1); y++) if (prof[y] > p) { p = prof[y]; yi = y; }
      return { p, y: yi };
    };
    /* その高さで、ラインが画面幅のどれだけに広がっているか（傾きに沿って測る） */
    const spanFor = (s, yy) => {
      let ok = 0, n = 0;
      for (let x = 0; x < 356; x += 2) {
        const yi = Math.round(yy + s * (x / 356 - 0.5));
        if (Math.abs(px(x, yi + 3) - px(x, yi - 3)) >= 15) ok++;
        n++;
      }
      return ok / n;
    };
    let bestS = null;
    for (const s of [0, -6, 6, -12, 12, -18, 18]) {
      const prof = profFor(s);
      const top = argmax(prof, 0.79, 0.915);
      if (!bestS || top.p > bestS.top.p) bestS = { s, prof, top };
    }
    slant = bestS.s;
    const top = bestS.top;
    const bot = argmax(bestS.prof, 0.92, 0.99);
    if (top.p < 60) return null;
    const rel = top.y / 508;
    if (rel < 0.80 || rel > 0.965) return null;
    if (spanFor(slant, top.y) < 0.70) return null;
    if (bot.p < Math.max(25, top.p * 0.4)) return null;
    if (spanFor(slant, bot.y) < 0.60) return null;
  } catch { return null; }
  /* 傾きがあれば、その分だけ画面全体を中心まわりに回した四隅にする。
     写真の隅は画面の外にあるので、これが最も近い推定になる。
     回した四隅で帯の証拠が保てない場合は、回さない画面全体を使う。 */
  let base = frame;
  if (Math.abs(slant) >= 3) {
    const th = Math.atan(slant * H / (508 * W));
    const cx = (W - 1) / 2, cy = (H - 1) / 2;
    const cos = Math.cos(th), sin = Math.sin(th);
    const rq = orderQuad(quadArr(frame).map(p => {
      const dx = p.x - cx, dy = p.y - cy;
      return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
    }));
    const info = quadInfo(rq, W, H);
    if (info.aspect >= 0.60 && info.aspect <= 0.82 &&
        stripLineScore(srcCanvas, rq) >= 0.85 && stripPairOk(srcCanvas, rq)) base = rq;
  }
  /* わずかな inset は輪郭で寄せ直す。寄せた結果が帯の証拠と画面全体の
     大きさを保つ場合だけ採用する */
  let best = base;
  const rq = refineQuad(fullMat, base);
  if (rq && rq !== base) {
    const ra = quadArr(rq), ba = quadArr(base);
    const maxMove = Math.max(...ra.map((p, i) => Math.hypot(p.x - ba[i].x, p.y - ba[i].y)));
    const info = quadInfo(rq, W, H);
    if (maxMove <= Math.max(W, H) * 0.035 && info.areaRatio >= 0.90 &&
        info.aspect >= 0.60 && info.aspect <= 0.82 &&
        stripLineScore(srcCanvas, rq) >= 0.85 && stripPairOk(srcCanvas, rq)) best = rq;
  }
  return best;
}
/* 下帯のないデザイン向け。輪郭候補の周囲で、長い辺に沿って明度差が
   連続する直線を探す。行末の空きには枠を作らず、四辺とも実測する。 */
function repeatedPhotoFrames(candidates, gray, W, H, scale) {
  const seeds = candidates.filter(c => c.osup >= 0.51 && c.step >= 0.42)
    .map(c => {
      const { w, h, aspect, rect, areaRatio } = quadInfo(c.q, W / scale, H / scale);
      const center = quadPointAt(c.q, .5, .5);
      return { x: center.x * scale, y: center.y * scale, w: w * scale, h: h * scale, aspect, rect, areaRatio };
    }).filter(s => s.aspect > .53 && s.aspect < .96 && s.rect > .72 && s.areaRatio >= .02 && s.areaRatio < .3);
  const similar = (a, b) => Math.abs(Math.log(a.w / b.w)) < .25 && Math.abs(Math.log(a.h / b.h)) < .34;
  const adjacent = (a, b) => similar(a, b) && Math.abs(Math.hypot((a.x-b.x)/a.w, (a.y-b.y)/a.h) - 1) < .25;
  const anchors = seeds.filter(a => seeds.some(b => adjacent(a,b)));
  if (anchors.length < 2) return [];
  const found = [];
  // y = k*x + b (horizontal) or x = k*y + b (vertical), in working pixels.
  // at を渡すとその位置を中心に、reach（辺の長さに対する比）の範囲だけを探す。
  // lean は傾きを expected に寄せる強さ。斜めから撮ると左右の辺は台形にすぼまり、
  // 上下の辺と直角にならないため、寄せすぎると辺が写真の縁から外れて切り取りがゆがむ
  function edge(x, y, w, h, vertical, sign, expected = 0, at = null, reach = null, lean = vertical ? .4 : 0, spread = 12) {
    const span = vertical ? h : w, size = vertical ? w : h;
    const mid = vertical ? y : x, target = at ?? (vertical ? x : y) + sign*size/2;
    const stride = vertical ? 1 : W;
    let best = { score: 0 };
    const radius = Math.max(2, Math.round(size * (reach ?? (vertical ? .13 : .20))));
    for (let d = -radius; d <= radius; d++) {
      // spread は探す傾きの幅（0.015 刻みの段数）。expected を中心に ±spread 段まで
      const from = Math.round(expected/.015) - spread, to = Math.round(expected/.015) + spread;
      for (let tilt = Math.max(-12, from); tilt <= Math.min(12, to); tilt++) {
        const k = tilt * .015, b = target + d - k*mid;
        let sum = 0;
        for (let i = 0; i < 32; i++) {
          const along = Math.round(mid + span * (i - 15.5) / 40);
          const across = Math.round(k*along + b);
          if (across < 2 || across >= (vertical ? W : H)-2 || along < 0 || along >= (vertical ? H : W)) continue;
          const j = vertical ? along*W + across : across*W + along;
          const delta = sign * (gray[j+2*stride] - gray[j-2*stride]);
          const sharp = Math.abs(gray[j+stride] - gray[j-stride]);
          sum += Math.min(1, (Math.abs(delta) + sharp) / 42) * (delta < 0 ? .78 : 1);
        }
        const score = sum/32 - (vertical ? .16*sign*d/radius : 0) - .12*Math.abs(d)/radius - lean*Math.abs(k-expected);
        if (score > best.score) best = { score, k, b };
      }
    }
    return best;
  }
  function corner(v, u) {
    const px = (v.b + v.k*u.b)/(1-v.k*u.k);
    return { x: px/scale, y: (u.k*px + u.b)/scale };
  }
  /* 四辺の直線から枠を作る。端の写真は画面から少しはみ出すことがあるため、
     はみ出しが幅の8%以内なら画面の縁に寄せて採用する */
  function frameOf({ left, right, top, bottom }) {
    const q = { tl: corner(left,top), tr: corner(right,top), bl: corner(left,bottom), br: corner(right,bottom) };
    const info = quadInfo(q, W/scale, H/scale);
    const slack = info.w * .08;
    if (quadArr(q).some(p => p.x < -slack || p.y < -slack || p.x*scale >= W + slack*scale || p.y*scale >= H + slack*scale)) return null;
    for (const p of quadArr(q)) {
      p.x = Math.min(Math.max(p.x, 0), (W-1)/scale);
      p.y = Math.min(Math.max(p.y, 0), (H-1)/scale);
    }
    const clamped = quadInfo(q, W/scale, H/scale);
    if (clamped.aspect < .58 || clamped.aspect > .85 || clamped.rect < .77) return null;
    const center = quadPointAt(q,.5,.5);
    return { q, x: center.x*scale, y: center.y*scale, w: clamped.w*scale, h: clamped.h*scale };
  }
  function fit({ x, y, w }) {
    const h = w / .70;
    if (x < w*.35 || y < h*.35 || x > W-w*.35 || y > H-h*.35) return;
    if (found.some(f => Math.hypot(x-f.x,y-f.y) < w*.35)) return;
    let top = edge(x,y,w,h,false,-1), bottom = edge(x,y,w,h,false,1);
    /* 1枚の写真の上下の辺はほぼ平行になる。スリーブの縁と写真の縁を片側ずつ拾うと
       辺が傾き、切り取った写真が回って見える。傾きが食い違うときは、
       確かな方の傾きに寄せて弱い方を探し直す */
    if (Math.abs(top.k - bottom.k) > .02) {
      const [strong, weak] = top.score >= bottom.score ? [top, 'bottom'] : [bottom, 'top'];
      const again = edge(x,y,w,h,false,weak === 'top' ? -1 : 1,strong.k,null,null,1.2);
      if (again.score >= .28) { if (weak === 'top') top = again; else bottom = again; }
    }
    const tilt = -(top.k + bottom.k)/2;
    // 上下の辺で中心位置を補正してから左右を探索する。
    y = ((top.k + bottom.k)*x + top.b + bottom.b)/2;
    const left = edge(x,y,w,h,true,-1,tilt-.025), right = edge(x,y,w,h,true,1,tilt+.025);
    const scores = [left,right,top,bottom].map(l => l.score);
    const score = scores.reduce((sum,v) => sum+v,0)/4;
    if (Math.min(...scores) < .28 || score < .61) return;
    const lines = { left, right, top, bottom };
    const frame = frameOf(lines);
    if (frame) found.push({ ...frame, lines, score });
  }
  anchors.forEach(fit);
  /* 見つけた枠の上下左右を順に調べる。輪郭が隣とつながって種にならなかった写真も、
     新しく見つけた枠からさらに隣をたどって拾う（1段だけだと格子の端まで届かない） */
  for (let i = 0; i < found.length && i < 24; i++) {
    const a = found[i];
    for (const dx of [-1,1]) fit({ ...a, x: a.x + dx*a.w*1.05 });
    for (const dy of [-1,1]) fit({ ...a, y: a.y + dy*a.h*1.05 });
  }
  const group = [];
  for (const f of found.sort((a,b) => b.score-a.score)) {
    if (!group.some(g => quadsOverlap(f.q,g.q))) group.push(f);
  }
  const frames = group.filter(a => group.some(b => adjacent(a,b)));
  if (frames.length < 3) return [];
  const ordered = [];
  while (frames.length) {
    const first = frames.sort((a,b) => a.y-b.y).shift();
    const row = [first];
    while (frames.length && frames[0].y-first.y < first.h*.4) row.push(frames.shift());
    row.sort((a,b) => a.x-b.x);
    /* 下帯の上端（写真→白い帯）や上の写真の帯は、写真の縁より強い段差になりやすい。
       取り違えると名前の帯ごと切れて読み取れないため、同じ行の写真の上端・下端から
       この写真の辺の位置を予想し、大きく外れた辺だけを予想位置の近くで探し直す */
    // 隣も外れていると予想が引きずられるため、直した辺を使ってもう一度見直す
    for (let pass = 0; pass < 2; pass++) {
    const fixed = row.map((f, n) => {
      const others = row.filter((_, m) => m !== n);
      if (others.length < 2) return f;
      const rowH = others.map(g => g.h).sort((a,b) => a-b)[Math.floor(others.length/2)];
      /* 帯を辺と取り違えた枠は行の中で短くなる。短い枠だけを直し、予想には
         高さが揃っている写真だけを使う（外れた枠に予想が引きずられないように） */
      if (f.h >= rowH*.95) return f;
      const good = others.filter(g => g.h >= rowH*.95);
      if (!good.length) return f;
      const lines = { ...f.lines };
      for (const [side, sign] of [['top',-1], ['bottom',1]]) {
        const pts = good.map(g => [g.x, g.lines[side].k*g.x + g.lines[side].b]);
        const mx = pts.reduce((s,p) => s+p[0], 0)/pts.length, my = pts.reduce((s,p) => s+p[1], 0)/pts.length;
        const vx = pts.reduce((s,p) => s+(p[0]-mx)**2, 0);
        const slope = vx ? pts.reduce((s,p) => s+(p[0]-mx)*(p[1]-my), 0)/vx : 0;
        const expected = my + slope*(f.x-mx), now = lines[side].k*f.x + lines[side].b;
        if (Math.abs(now-expected) < rowH*.06) continue;
        // 傾きは同じ行の写真の同じ辺にそろえる（行の写真はほぼ同じ向きで並ぶ）
        const rowK = good.map(g => g.lines[side].k).sort((a,b) => a-b)[Math.floor(good.length/2)];
        const again = edge(f.x, f.y, f.w, rowH, false, sign, rowK, expected, .05, 0, 2);
        if (again.score >= .5) lines[side] = again;
      }
      if (lines.top === f.lines.top && lines.bottom === f.lines.bottom) return f;
      const frame = frameOf(lines);
      return frame && frame.h <= rowH*1.1 && frame.h >= rowH*.9 ? { ...f, ...frame, lines } : f;
    });
    row.splice(0, row.length, ...fixed);
    }
    // スリーブの影を隣の写真の辺として拾ったときは、交差した部分だけを分ける。
    for (let i = 1; i < row.length; i++) {
      const a = row[i-1], b = row[i];
      if (!adjacent(a,b)) continue;
      for (const [right, left] of [[a.q.tr,b.q.tl], [a.q.br,b.q.bl]]) {
        if (right.x > left.x) right.x = left.x = (right.x + left.x)/2;
      }
    }
    ordered.push(...row.map(f => f.q));
  }
  return ordered.slice(0,12);
}

function findCardQuad(srcMat, srcCanvas) {
  const cv = window.cv;
  const W = srcMat.cols, H = srcMat.rows;
  const scale = Math.min(1, 1200 / Math.max(W, H));
  const small = new cv.Mat();
  if (scale < 1) cv.resize(srcMat, small, new cv.Size(Math.round(W * scale), Math.round(H * scale)), 0, 0, cv.INTER_LINEAR);
  else srcMat.copyTo(small);
  const gray = new cv.Mat();
  cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
  const blur = new cv.Mat();
  cv.medianBlur(gray, blur, 7);
  let grayC = gray;
  try {
    const clahe = new cv.CLAHE(2.0, new cv.Size(8, 8));
    const tmp = new cv.Mat();
    clahe.apply(gray, tmp);
    grayC = tmp;
    clahe.delete();
  } catch {}
  const blurC = new cv.Mat();
  cv.medianBlur(grayC, blurC, 7);
  const mkEdge = (srcBlur, lo, hi, closeK, dil) => {
    const e = new cv.Mat();
    cv.Canny(srcBlur, e, lo, hi);
    const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(closeK, closeK));
    cv.morphologyEx(e, e, cv.MORPH_CLOSE, k); k.delete();
    if (dil) { const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)); cv.dilate(e, e, k3); k3.delete(); }
    return e;
  };
  const mkAdaptive = (src, block, c, closeK) => {
    const t = new cv.Mat();
    cv.adaptiveThreshold(src, t, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, block, c);
    const e = new cv.Mat();
    cv.Canny(t, e, 50, 150);
    const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(closeK, closeK));
    cv.morphologyEx(e, e, cv.MORPH_CLOSE, k); k.delete();
    t.delete();
    return e;
  };
  const variants = [
    mkEdge(blur, 40, 120, 20, true),
    mkEdge(blur, 25, 75, 28, false),
    mkEdge(blurC, 30, 90, 15, true),
    mkEdge(blurC, 18, 55, 34, false),
    mkEdge(blur, 15, 45, 12, true),
    mkAdaptive(blur, 31, 8, 12),
    mkAdaptive(blurC, 41, 10, 18),
  ];
  let cands = [];
  let candsPair = [];
  for (const e of variants) {
    collectQuads2(e, scale, W, H, cands);
    /* 結合候補プール: 2枚がつながった形（横長・縦長）だけを別に集める。
       通常の採点では縦横比が1枚の形から外れて埋もれるため、救済レーン専用に残す */
    collectQuads2(e, scale, W, H, candsPair, scoreQuadPair, 40);
    e.delete();
  }
  candsPair = dedupeQuads(candsPair).slice(0, 8);
  cands = cands.filter(c => c.info.areaRatio >= 0.06 && c.info.areaRatio <= 0.95);
  /* 小さいカード用 variant: 並んだ写真同士の隙間は数十pxしかないので、
     閉カーネルが大きいと隣の写真と1つの輪郭に繋がってしまう。
     カーネルを隙間より小さくし、面積比の下限も下げて別プールで集める。 */
  const smallVariants = [
    mkEdge(blur, 25, 75, 5, false),
    mkEdge(blur, 15, 45, 9, false),
    mkEdge(blurC, 20, 60, 5, false),
  ];
  let candsSmall = [];
  for (const e of smallVariants) {
    collectQuads2(e, scale, W, H, candsSmall, scoreQuadMulti, 80);
    collectBandSeeds(e, scale, W, H, candsSmall);
    e.delete();
  }
  candsSmall = candsSmall.filter(c => c.info.areaRatio >= 0.02 && c.info.areaRatio <= 0.32);
  let result = null, loose = null, quads = [];
  let repeated = [];
  if (cands.length || candsSmall.length) {
    const prelim = [
      ...dedupeQuads(cands).slice(0, 14).map(c => ({ ...c, small: false })),
      ...dedupeQuads(candsSmall).slice(0, 30).map(c => ({ ...c, small: true, band: !!c.band })),
    ];
    const SW = small.cols, SH = small.rows;
    const gxM = new cv.Mat(), gyM = new cv.Mat();
    cv.Sobel(blur, gxM, cv.CV_32F, 1, 0, 3);
    cv.Sobel(blur, gyM, cv.CV_32F, 0, 1, 3);
    const gx = gxM.data32F, gy = gyM.data32F;
    const mag = new Float32Array(SW * SH);
    for (let i = 0; i < mag.length; i++) mag[i] = Math.hypot(gx[i], gy[i]);
    const grayData = blur.data;
    const rescored = prelim.map(c => {
      const qS = quadArr(c.q).map(p => ({ x: p.x * scale, y: p.y * scale }));
      const osup = orientedSupport(gx, gy, mag, qS, SW, SH);
      const step = stepScore(grayData, qS, SW, SH);
      const sl = stripLineScore(srcCanvas, c.q);
      const aspectScore = Math.exp(-Math.pow(Math.log(c.info.aspect / 0.70), 2) / (2 * 0.22 * 0.22));
      const combined = Math.pow(osup, 1.2) * (0.4 + 0.6 * step) * Math.sqrt(aspectScore) * Math.sqrt(c.info.rect) * (0.5 + 0.5 * sl);
      return { q: c.q, combined, osup, step, sl, v2: c.score, small: c.small, band: c.band };
    });
    /* 帯シードは幾何学的な近似で、辺が写真の内側に落ちていることがある。
       採否の前に輪郭で精緻化し、良くなった場合だけ差し替えて判定する。 */
    for (const c of rescored) {
      if (!c.band || c.sl < 0.35 || c.v2 < 0.5 || c.combined < 0.25) continue;
      const rq = refineQuad(srcMat, c.q);
      if (!rq || rq === c.q) continue;
      const qS = quadArr(rq).map(p => ({ x: p.x * scale, y: p.y * scale }));
      const osup2 = orientedSupport(gx, gy, mag, qS, SW, SH);
      const step2 = stepScore(grayData, qS, SW, SH);
      const sl2 = stripLineScore(srcCanvas, rq);
      const info2 = quadInfo(rq, W, H);
      const aspectScore2 = Math.exp(-Math.pow(Math.log(info2.aspect / 0.70), 2) / (2 * 0.22 * 0.22));
      const combined2 = Math.pow(osup2, 1.2) * (0.4 + 0.6 * step2) * Math.sqrt(aspectScore2) * Math.sqrt(info2.rect) * (0.5 + 0.5 * sl2);
      if (combined2 > c.combined && (!stripPairOk(srcCanvas, c.q) || stripPairOk(srcCanvas, rq))) {
        c.q = rq; c.combined = combined2; c.osup = osup2; c.step = step2; c.sl = sl2;
        c.v2 = Math.max(c.v2, scoreQuadMulti(info2));
      }
    }
    gxM.delete(); gyM.delete();
    rescored.sort((a, b) => b.combined - a.combined);
    repeated = repeatedPhotoFrames(rescored, gray.data, SW, SH, scale);
    const best = rescored[0];
    const accept = c => {
      if (c.small) {
        /* 小さい候補は誤検出の余地が大きいので、下帯ライン（生写真の署名）を
           必須にし、辺サポートも強めに要求する */
        return c.sl >= 0.35 && ((c.v2 >= 0.5 && c.osup >= 0.55) || c.combined >= 0.55);
      }
      const laneA = c.v2 >= 0.5;
      const laneB = c.combined >= 0.5 && c.osup >= 0.6 && c.sl >= 0.35;
      const laneC = c.combined >= 0.36 && c.osup >= 0.48;
      const stepOk = !(c.step < 0.25 && c.osup < 0.75 && !laneA);
      return (laneA || laneB || laneC) && stepOk;
    };
    /* 複数枚写り込み対応: 合格した候補を、重ならない範囲で最大12枚まで拾う */
    const picked = [];
    for (const c of rescored) {
      if (picked.length >= 12) break;
      if (!accept(c)) continue;
      if (picked.some(p => quadsOverlap(p.q, c.q))) continue;
      picked.push(c);
    }
    if (picked.length) {
      quads = picked.map(c => {
        const refined = refineQuad(srcMat, c.q);
        const inner = findInnerPhoto(srcCanvas, refined);
        const cand = inner ? refineQuad(srcMat, inner) : refined;
        /* 精緻化で下帯の組が壊れた場合は精緻化前を守る（下端が帯の下ラインに
           吸着すると、写真の下部が切れた四隅になってしまう） */
        if (!inner && cand !== c.q && stripPairOk(srcCanvas, c.q) && !stripPairOk(srcCanvas, cand)) return c.q;
        return cand;
      });
      /* 隣り合う写真の区切り線を見落とすと、2枚が1つの枠として採用されることがある。
         1枚分より明らかに大きい枠は、継ぎ目の根拠がある場合だけ割り直す。
         断片には下帯（生写真の署名）の証拠も要求し、写真+背景のような
         枠を誤って割らないようにする */
      quads = splitMergedQuads(srcMat, quads, W, H, l => stripLineScore(srcCanvas, l) >= 0.35);
      result = quads[0];
    }
    else if (best.combined >= 0.15) loose = best.q; // 切り取りはしないが、ポーズ推定の参考枠には使う
  }
  /* 結合候補の救済: 2枚が密着すると外周の枠は縦横比が1枚の形から外れ、
     通常の採否では枠ごと落ちて写真が丸ごと消える。結合候補プールから
     継ぎ目の根拠で割れるものだけを拾い、断片の下帯スコアも確認してから足す */
  if (quads.length < 12 && candsPair.length) {
    const areas = quads.map(q => quadInfo(q, W, H).areaRatio).sort((a, b) => a - b);
    const medArea = areas.length ? areas[Math.floor(areas.length / 2)] : 0;
    for (const c of candsPair) {
      if (quads.length >= 12) break;
      if (!mergedSuspectDir(quadInfo(c.q, W, H), medArea)) continue;
      if (quads.some(q => quadsOverlap(q, c.q))) continue;
      const leaves = trySplitMerged(srcMat, c.q, W, H, medArea, 0);
      if (!leaves) continue;
      if (leaves.some(l => quads.some(q => quadsOverlap(q, l)))) continue;
      if (!leaves.every(l => stripLineScore(srcCanvas, l) >= 0.35)) continue;
      quads.push(...leaves);
    }
    if (quads.length) result = quads[0];
  }
  /* フレームいっぱいの1枚は、縁が画面の縁と重なって輪郭では取れない。
     下帯の証拠が画面全体に対して揃う場合だけ画面全体を採用し、
     写真内部の模様への誤検出より優先する。 */
  const ff = fullFrameQuad(srcMat, srcCanvas, W, H);
  if (ff) { result = ff; quads = [ff]; }
  if (repeated.length > quads.length) { quads = repeated; result = quads[0]; loose = null; }
  small.delete(); gray.delete(); blur.delete();
  if (grayC !== gray) grayC.delete();
  blurC.delete();
  return { quad: result, loose, quads };
}
/* ============ 結合枠の再分割（隣り合う写真の区切り線の見落とし対策） ============
   生写真は 89×127mm（縦横比 約0.70）。検出枠の縦横比が 1.0 近く以上あれば
   横に2枚つながった疑い、0.50 以下なら縦に2枚の疑いがある。また形が1枚風でも
   周囲の写真の 1.75 倍以上の面積があれば疑う。疑った枠は台形補正した平面で
   中央付近の継ぎ目（全長にわたって続く強いエッジ）を探し、根拠が取れた場合だけ
   割る。割った断片がすべて1枚分の形に収まらない場合は割らず、元の枠を残す。 */
function mergedSuspectDir(info, medArea) {
  if (info.aspect >= 0.98) return 'v'; // 横に並んだ2枚 → 縦の継ぎ目で割る
  if (info.aspect <= 0.50) return 'h'; // 縦に重なった2枚 → 横の継ぎ目で割る
  if (medArea > 0 && info.areaRatio >= medArea * 1.75) return info.aspect >= 0.70 ? 'v' : 'h';
  return null;
}
function warpMatTo(mat, q, outW, outH) {
  const cv = window.cv;
  const src = cv.matFromArray(4, 1, cv.CV_32FC2, [q.tl.x, q.tl.y, q.tr.x, q.tr.y, q.br.x, q.br.y, q.bl.x, q.bl.y]);
  const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW, 0, outW, outH, 0, outH]);
  const M = cv.getPerspectiveTransform(src, dst);
  const out = new cv.Mat();
  cv.warpPerspective(mat, out, M, new cv.Size(outW, outH));
  src.delete(); dst.delete(); M.delete();
  return out;
}
/* 枠を台形補正し、中央付近（30%〜70%）で継ぎ目の位置（0..1）を探す。
   継ぎ目とみなす条件: 勾配プロファイルの鋭いピークがあり、そのピークが
   8ブロック中5つ以上で各ブロックの中央値の1.5倍以上（=線がほぼ全長に続く）。
   あわせて、両断片の縦横比が1枚分に収まる位置であることも要求する。 */
function findSeamT(mat, q, info, dir) {
  const cv = window.cv;
  const outH = 720;
  const outW = Math.max(60, Math.round(outH * info.aspect));
  let warped = null, gray = null, sob = null;
  try {
    warped = warpMatTo(mat, q, outW, outH);
    gray = new cv.Mat();
    cv.cvtColor(warped, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, gray, new cv.Size(3, 3), 0);
    sob = new cv.Mat();
    cv.Sobel(gray, sob, cv.CV_32F, dir === 'v' ? 1 : 0, dir === 'v' ? 0 : 1, 3);
    const d = sob.data32F;
    const L = dir === 'v' ? outW : outH;   // 継ぎ目を探す軸の長さ
    const T = dir === 'v' ? outH : outW;   // 継ぎ目が続く方向の長さ
    const at = (l, t) => Math.abs(d[dir === 'v' ? t * outW + l : l * outW + t]);
    const prof = new Float32Array(L);
    for (let l = 0; l < L; l++) {
      let s = 0;
      for (let t = 0; t < T; t++) s += at(l, t);
      prof[l] = s / T;
    }
    // プロファイルを平滑化（幅は軸の約1.2%）
    const rad = Math.max(1, Math.round(L * 0.012));
    const sm = new Float32Array(L);
    for (let l = 0; l < L; l++) {
      let s = 0, n = 0;
      for (let k = -rad; k <= rad; k++) { const j = l + k; if (j >= 0 && j < L) { s += prof[j]; n++; } }
      sm[l] = s / n;
    }
    const lo = Math.floor(L * 0.30), hi = Math.ceil(L * 0.70);
    const range = [...sm.slice(lo, hi)].sort((a, b) => a - b);
    const med = range[Math.floor(range.length / 2)] || 0;
    /* 下帯ゾーン（継ぎ目方向の下端10%）のプロファイル。写真同士の境目は
       下帯の中にも線が続くが、写真内部の模様のエッジは下帯では消える。
       ピークの選択と採否の両方を、この証拠で絞る */
    let sb = null, sbMed = 0;
    if (dir === 'v') {
      /* 下帯の中の境目線は細く鋭いので、平滑化すると証拠が薄まる。生のまま使う */
      const b0 = Math.floor(T * 0.90);
      sb = new Float32Array(L);
      for (let l = 0; l < L; l++) {
        let s = 0;
        for (let t = b0; t < T; t++) s += at(l, t);
        sb[l] = s / Math.max(1, T - b0);
      }
      const br = [...sb.slice(lo, hi)].sort((a, b) => a - b);
      sbMed = br[Math.floor(br.length / 2)] || 0;
    }
    /* 2枚とも同じ判型（縦横比 約0.70）なので、正しい継ぎ目は両断片の
       縦横比がそろって 0.70 に近くなる位置にある。内部の模様のエッジは
       位置が偏るため、この事前分布で大きく割り引く */
    const leafFit = tt => {
      const la = dir === 'v' ? tt * info.aspect : info.aspect / tt;
      const lb = dir === 'v' ? (1 - tt) * info.aspect : info.aspect / (1 - tt);
      return Math.exp(-((la - 0.70) ** 2 + (lb - 0.70) ** 2) / (2 * 0.09 * 0.09));
    };
    let peak = -1, peakScore = 0;
    for (let l = lo; l < hi; l++) {
      let v = sm[l] * leafFit(l / L);
      if (sb && sbMed > 0) v *= Math.min(1, Math.max(0.25, sb[l] / (sbMed * 3)));
      if (v > peakScore) { peakScore = v; peak = l; }
    }
    if (peak < 0 || med <= 0 || sm[peak] < med * 1.6) return null;
    if (sb && sbMed > 0) {
      let sbPeak = 0;
      for (let l = Math.max(lo, peak - rad * 2); l <= Math.min(hi - 1, peak + rad * 2); l++) sbPeak = Math.max(sbPeak, sb[l]);
      if (sbPeak < sbMed * 1.8) return null;
    }
    // 連続性: 継ぎ目方向を8ブロックに分け、各ブロックでもピークが立っているか。
    // ブロック側も平滑化し、ピーク近傍の最大で見る（線の数pxのブレや、
    // 継ぎ目方向が短い場合のノイズで、本物の線を落とさないため）
    const BLOCKS = 8;
    let strong = 0;
    for (let b = 0; b < BLOCKS; b++) {
      const t0 = Math.floor(T * b / BLOCKS), t1 = Math.floor(T * (b + 1) / BLOCKS);
      const bp = new Float32Array(L);
      for (let l = 0; l < L; l++) {
        let s = 0;
        for (let t = t0; t < t1; t++) s += at(l, t);
        bp[l] = s / Math.max(1, t1 - t0);
      }
      const bs = new Float32Array(L);
      for (let l = 0; l < L; l++) {
        let s = 0, n = 0;
        for (let k = -rad; k <= rad; k++) { const j = l + k; if (j >= 0 && j < L) { s += bp[j]; n++; } }
        bs[l] = s / n;
      }
      const brange = [...bs.slice(lo, hi)].sort((a, b2) => a - b2);
      const bmed = brange[Math.floor(brange.length / 2)] || 0;
      let bpeak = 0;
      for (let l = Math.max(lo, peak - rad * 2); l <= Math.min(hi - 1, peak + rad * 2); l++) bpeak = Math.max(bpeak, bs[l]);
      if (bmed > 0 && bpeak >= bmed * 1.5) strong++;
    }
    if (strong < 5) return null;
    // ピーク位置を重み付きで微調整する
    let ws = 0, wp = 0;
    for (let l = Math.max(lo, peak - rad * 2); l <= Math.min(hi - 1, peak + rad * 2); l++) {
      const wgt = Math.max(0, sm[l] - med);
      ws += wgt; wp += wgt * l;
    }
    const t = ws > 0 ? (wp / ws) / L : peak / L;
    // 最終確認: 両断片が1枚分の縦横比に収まる位置でなければ割らない
    const la = dir === 'v' ? t * info.aspect : info.aspect / t;
    const lb = dir === 'v' ? (1 - t) * info.aspect : info.aspect / (1 - t);
    if (la < 0.56 || la > 0.86 || lb < 0.56 || lb > 0.86) return null;
    return t;
  } catch { return null; }
  finally { [warped, gray, sob].forEach(m => { try { m && m.delete(); } catch {} }); }
}
function splitQuadAt(q, t, dir) {
  const lerp = (a, b) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  if (dir === 'v') {
    const top = lerp(q.tl, q.tr), bot = lerp(q.bl, q.br);
    return [{ tl: q.tl, tr: top, br: bot, bl: q.bl }, { tl: top, tr: q.tr, br: q.br, bl: bot }];
  }
  const left = lerp(q.tl, q.bl), right = lerp(q.tr, q.br);
  return [{ tl: q.tl, tr: q.tr, br: right, bl: left }, { tl: left, tr: right, br: q.br, bl: q.bl }];
}
function quadPointAt(q, u, v) {
  const top = { x: q.tl.x + (q.tr.x - q.tl.x) * u, y: q.tl.y + (q.tr.y - q.tl.y) * u };
  const bot = { x: q.bl.x + (q.br.x - q.bl.x) * u, y: q.bl.y + (q.br.y - q.bl.y) * u };
  return { x: top.x + (bot.x - top.x) * v, y: top.y + (bot.y - top.y) * v };
}
/* 端と端が密着して継ぎ目の線が見えない場合の等分割。
   生写真は全て同じ判型（89×127）なので、結合した外形の縦横比が
   「横2枚・縦2枚・3×2 のような格子」に合えば、その格子で等分する。
   正方形に近い格子（2×2 など）は1枚の写真と区別がつかないため、
   他の写真の面積と比べて明確に大きい場合だけ試す。
   断片が本物の写真かは、呼び出し側が下帯ラインで確認する。 */
function tryGridSplit(q, W, H, medArea) {
  const info = quadInfo(q, W, H);
  const ASP = 89 / 127;
  const grids = [];
  for (const [cols, rows] of [[2, 1], [1, 2], [3, 1], [1, 3], [3, 2], [2, 3], [2, 2], [3, 3]]) {
    const dev = Math.abs(Math.log(info.aspect / (cols * ASP / rows)));
    if (dev < 0.16) grids.push({ cols, rows, dev });
  }
  grids.sort((a, b) => a.dev - b.dev);
  for (const { cols, rows } of grids) {
    if (cols === rows && !(medArea > 0 && info.areaRatio >= medArea * cols * rows * 0.72)) continue;
    const leaves = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      leaves.push(orderQuad([
        quadPointAt(q, c / cols, r / rows),
        quadPointAt(q, (c + 1) / cols, r / rows),
        quadPointAt(q, (c + 1) / cols, (r + 1) / rows),
        quadPointAt(q, c / cols, (r + 1) / rows),
      ]));
    }
    const plausible = leaves.every(l => {
      const li = quadInfo(l, W, H);
      return li.aspect >= 0.54 && li.aspect <= 0.88 && li.areaRatio >= 0.012;
    });
    if (plausible) return leaves;
  }
  return null;
}
function trySplitMerged(mat, q, W, H, medArea, depth) {
  const info = quadInfo(q, W, H);
  const dir = mergedSuspectDir(info, medArea);
  if (!dir || depth >= 2) return null;
  const t = findSeamT(mat, q, info, dir);
  if (t !== null) {
    const [a, b] = splitQuadAt(q, t, dir);
    const leaves = [...(trySplitMerged(mat, a, W, H, medArea, depth + 1) || [a]),
                    ...(trySplitMerged(mat, b, W, H, medArea, depth + 1) || [b])];
    // 断片がすべて1枚分の形に収まる場合だけ採用する（誤分割の防止）
    const plausible = leaves.length >= 2 && leaves.every(l => {
      const i = quadInfo(l, W, H);
      return i.aspect >= 0.48 && i.aspect <= 1.0 && i.areaRatio >= 0.015;
    });
    if (plausible) return leaves;
  }
  return tryGridSplit(q, W, H, medArea);
}
/* 2枚がつながった形専用の採点: 縦横比が横並び2枚（約1.40）か
   縦重ね2枚（約0.35）に近い候補を拾う。通常プールとは別に使う。 */
function scoreQuadPair(info) {
  if (info.areaRatio < 0.03 || info.areaRatio > 0.95) return 0;
  const gauss = target => Math.exp(-Math.pow(Math.log(info.aspect / target), 2) / (2 * 0.25 * 0.25));
  // 横2枚(1.40)・縦2枚(0.35)・横3枚(2.10)・縦3枚(0.23)
  return Math.max(gauss(1.40), gauss(0.35), gauss(2.10), gauss(0.234)) * info.rect;
}
function splitMergedQuads(mat, quads, W, H, okLeaf) {
  if (quads.length < 1) return quads;
  const areas = quads.map(q => quadInfo(q, W, H).areaRatio).sort((a, b) => a - b);
  const medArea = areas[Math.floor(areas.length / 2)] || 0;
  const out = [];
  for (const q of quads) {
    const leaves = trySplitMerged(mat, q, W, H, medArea, 0);
    // okLeaf が与えられた場合、断片すべてがそれを通る場合だけ分割を採用する
    out.push(...(leaves && (!okLeaf || leaves.every(okLeaf)) ? leaves : [q]));
  }
  return out.slice(0, 12);
}

/** 2つの四角形が実質同じカードを指していないか（bbox の重なり率で判定） */
function quadsOverlap(a, b) {
  const bb = q => {
    const xs = quadArr(q).map(p => p.x), ys = quadArr(q).map(p => p.y);
    return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  };
  const A = bb(a), B = bb(b);
  const iw = Math.max(0, Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0));
  const ih = Math.max(0, Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0));
  const inter = iw * ih;
  const areaA = (A.x1 - A.x0) * (A.y1 - A.y0), areaB = (B.x1 - B.x0) * (B.y1 - B.y0);
  return inter / Math.max(1, Math.min(areaA, areaB)) > 0.35;
}
function warpCard(srcCanvas, q, outW, outH) {
  const cv = window.cv;
  const src = cv.imread(srcCanvas);
  const dst = new cv.Mat();
  const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [q.tl.x, q.tl.y, q.tr.x, q.tr.y, q.br.x, q.br.y, q.bl.x, q.bl.y]);
  const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW, 0, outW, outH, 0, outH]);
  const M = cv.getPerspectiveTransform(srcPts, dstPts);
  cv.warpPerspective(src, dst, M, new cv.Size(outW, outH), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
  const out = document.createElement('canvas');
  cv.imshow(out, dst);
  src.delete(); dst.delete(); srcPts.delete(); dstPts.delete(); M.delete();
  return out;
}

function readCropPixels(canvas) {
  return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
}

/** Manual crops also work when OpenCV cannot be loaded. */
function warpManualCard(source, quad, outputWidth = 1050) {
  const [tl, tr, br, bl] = quadArr(quad);
  const dx1 = tr.x - br.x, dx2 = bl.x - br.x;
  const dy1 = tr.y - br.y, dy2 = bl.y - br.y;
  const dx3 = tl.x - tr.x + br.x - bl.x, dy3 = tl.y - tr.y + br.y - bl.y;
  const determinant = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(determinant) < 1) throw new Error('invalid_crop');
  // Map the output unit square to the four source corners.
  const g = (dx3 * dy2 - dx2 * dy3) / determinant;
  const h = (dx1 * dy3 - dx3 * dy1) / determinant;
  const ax = tr.x - tl.x + g * tr.x, bx = bl.x - tl.x + h * bl.x;
  const ay = tr.y - tl.y + g * tr.y, by = bl.y - tl.y + h * bl.y;
  const out = document.createElement('canvas');
  out.width = outputWidth;
  out.height = Math.round(outputWidth * 1498 / 1050);
  const ctx = out.getContext('2d');
  const output = ctx.createImageData(out.width, out.height);
  const { width, height, data: input } = source;
  for (let y = 0; y < out.height; y++) {
    const v = y / (out.height - 1);
    for (let x = 0; x < out.width; x++) {
      const u = x / (out.width - 1);
      const scale = 1 / (g * u + h * v + 1);
      const sx = Math.max(0, Math.min(width - 1, (ax * u + bx * v + tl.x) * scale));
      const sy = Math.max(0, Math.min(height - 1, (ay * u + by * v + tl.y) * scale));
      const ix = Math.floor(sx), iy = Math.floor(sy);
      const right = Math.min(ix + 1, width - 1), bottom = Math.min(iy + 1, height - 1);
      const leftWeight = 1 - (sx - ix), topWeight = 1 - (sy - iy);
      const topLeft = (iy * width + ix) * 4, topRight = (iy * width + right) * 4;
      const bottomLeft = (bottom * width + ix) * 4, bottomRight = (bottom * width + right) * 4;
      const dest = (y * out.width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const upper = input[topLeft + channel] * leftWeight + input[topRight + channel] * (1 - leftWeight);
        const lower = input[bottomLeft + channel] * leftWeight + input[bottomRight + channel] * (1 - leftWeight);
        output.data[dest + channel] = upper * topWeight + lower * (1 - topWeight);
      }
    }
  }
  ctx.putImageData(output, 0, 0);
  return out;
}
/** 画像から生写真の四隅を検出する。確信がなければ quad は null。
    loose は「切り取りには使わないがポーズ推定の参考になる」最良候補の枠。 */
async function detectQuadFull(srcCanvas, opts = {}) {
  /* scanner: false は「ライブラリを読めず検出自体ができなかった」場合。
     「写真を検出できなかった」と区別して呼び出し側で案内を変える */
  if (!(await ensureScanner(opts))) return { quad: null, loose: null, quads: [], scanner: false };
  const work = (async () => {
    const cv = window.cv;
    const mat = cv.imread(srcCanvas);
    try {
      return findCardQuad(mat, srcCanvas);
    } finally { mat.delete(); }
  })();
  // 初回はライブラリ読込で時間がかかるため長め、それでも終わらなければ元画像で続行。
  // 追加フローでは切り抜きを読み取りより先に済ませるため、長めの上限を指定できる。
  const timeoutMs = opts.timeoutMs ?? 30000;
  return Promise.race([
    work,
    new Promise(res => setTimeout(() => res({ quad: null, loose: null, quads: [] }), timeoutMs)),
  ]).catch(() => ({ quad: null, loose: null, quads: [] }));
}
async function detectQuad(srcCanvas) {
  return (await detectQuadFull(srcCanvas)).quad;
}
/** 検出した四隅の内側に「写真そのもの」がもう一段入っていないか探す。
    スリーブや台紙ごと切り取ってしまった場合の対策で、ワープ後の正面画像なら
    写真は軸平行に近い大きな矩形として見つかる。見つけた矩形の外側の帯が
    白フチ（明るい）なら、それは写真の内側の絵柄なので何もしない。 */
function findInnerPhoto(srcCanvas, outerQ) {
  const cv = window.cv;
  const WW = 480, WH = 686;
  let mat = null, gray = null, edge = null, contours = null, hier = null;
  try {
    const warped = warpCard(srcCanvas, outerQ, WW, WH);
    if (!warped) return null;
    const ctx = warped.getContext('2d', { willReadFrequently: true });
    const imgData = ctx.getImageData(0, 0, WW, WH);
    mat = new cv.Mat(WH, WW, cv.CV_8UC4);
    mat.data.set(imgData.data);
    gray = new cv.Mat();
    cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
    edge = new cv.Mat();
    cv.Canny(gray, edge, 50, 150);
    contours = new cv.MatVector();
    hier = new cv.Mat();
    cv.findContours(edge, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let best = null, bestArea = 0;
    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      const area = cv.contourArea(cnt);
      const ratio = area / (WW * WH);
      if (ratio >= 0.45 && ratio <= 0.97) {
        const peri = cv.arcLength(cnt, true);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.02 * peri, true);
        if (approx.rows === 4) {
          const d = approx.data32S;
          const pts = [];
          for (let k = 0; k < 4; k++) pts.push({ x: d[k * 2], y: d[k * 2 + 1] });
          if (area > bestArea) { bestArea = area; best = pts; }
        }
        approx.delete();
      }
      cnt.delete();
    }
    if (!best) return null;
    const inner = orderQuad(best);
    /* 帯の明るさ: ワープの四隅と内側四隅を結んだ中点などをサンプル */
    const g = gray.data;
    const oc = [{ x: 0, y: 0 }, { x: WW, y: 0 }, { x: WW, y: WH }, { x: 0, y: WH }];
    const ic = quadArr(inner);
    let sum = 0, n = 0;
    const smp = (x, y) => {
      const lx = Math.min(Math.max(Math.round(x), 1), WW - 2);
      const ly = Math.min(Math.max(Math.round(y), 1), WH - 2);
      sum += g[ly * WW + lx]; n++;
    };
    for (let i = 0; i < 4; i++) {
      smp((oc[i].x + ic[i].x) / 2, (oc[i].y + ic[i].y) / 2);
      const o1 = oc[i], o2 = oc[(i + 1) % 4], i1 = ic[i], i2 = ic[(i + 1) % 4];
      smp((o1.x + o2.x + i1.x + i2.x) / 4, (o1.y + o2.y + i1.y + i2.y) / 4);
    }
    if (!n || sum / n >= 225) return null;
    /* ワープ座標 → 元画像座標へ戻す */
    const srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, WW, 0, WW, WH, 0, WH]);
    const dstArr = quadArr(outerQ);
    const dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, dstArr.flatMap(p => [p.x, p.y]));
    const M = cv.getPerspectiveTransform(srcPts, dstPts);
    const inPts = cv.matFromArray(4, 1, cv.CV_32FC2, ic.flatMap(p => [p.x, p.y]));
    const outPts = new cv.Mat();
    cv.perspectiveTransform(inPts, outPts, M);
    const od = outPts.data32F;
    const mapped = [];
    for (let k = 0; k < 4; k++) mapped.push({ x: od[k * 2], y: od[k * 2 + 1] });
    srcPts.delete(); dstPts.delete(); M.delete(); inPts.delete(); outPts.delete();
    return orderQuad(mapped);
  } catch { return null; } finally {
    if (mat) mat.delete();
    if (gray) gray.delete();
    if (edge) edge.delete();
    if (contours) contours.delete();
    if (hier) hier.delete();
  }
}

function canvasToBlob(cv, q = 0.92) {
  return new Promise(r => cv.toBlob(r, 'image/jpeg', q));
}
let _webpOk = null;
/** 保存用エンコード: WebP 書き出しに対応していれば WebP（JPEG比で約3割小さい）、無ければ JPEG。
    対応判定は初回のみ。OCR ストリップには使わない（サーバーは JPEG 前提）。 */
async function encodeSmart(cv, q = 0.72) {
  if (_webpOk === null) {
    const probe = await new Promise(r => cv.toBlob(r, 'image/webp', q));
    _webpOk = !!(probe && probe.type === 'image/webp');
    if (_webpOk) return probe;
  } else if (_webpOk) {
    return new Promise(r => cv.toBlob(r, 'image/webp', q));
  }
  return new Promise(r => cv.toBlob(r, 'image/jpeg', q));
}
function downscaleCanvas(src, maxLong) {
  const scale = Math.min(1, maxLong / Math.max(src.width, src.height));
  if (scale === 1) return src;
  const c = document.createElement('canvas');
  c.width = Math.round(src.width * scale);
  c.height = Math.round(src.height * scale);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}
/** Drive保存用。判定用の画像には適用しない。 */
async function makeStorageBlob(srcCanvas) {
  const high = highQualityPhotos();
  const blob = await encodeSmart(downscaleCanvas(srcCanvas, high ? 1600 : 1024), high ? 0.80 : 0.55);
  if (!blob?.size) throw new Error('画像を保存用に変換できませんでした。');
  return blob;
}
async function storageBlobFromFile(file) {
  const url = URL.createObjectURL(file);
  try {
    return await makeStorageBlob(makeMasterCanvas(await loadImg(url), highQualityPhotos() ? 1600 : 1024));
  } finally {
    URL.revokeObjectURL(url);
  }
}
/** 作業用マスター: 元画質寄り（長辺 4000px まで）。OCR と切り取りはここから作る */
function makeMasterCanvas(img, maxEdge = 4000) {
  const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/* ============ ポーズ推定（顔の大きさ＋体の写り方） ============
   切り取り済みカードに対する簡易推定。実測（ユーザー提供サンプル）由来の閾値:
   ヨリ=顔高さ比0.31–0.41 / 座り=体bboxアスペクト1.08–1.93・高さ0.42–0.71 /
   ヒキ=顔0.07–0.08・アスペクト0.49–0.64。あくまで先行選択で、ユーザーが直せる。 */
let _faceCascade = null; // 'ok' | 'failed' | CascadeClassifier
let _faceCascadePromise = null; // 読込中は同じ試行に相乗りする（多重取得防止）
async function ensureFaceCascade() {
  if (_faceCascade) return _faceCascade === 'ok' ? window._fcObj : null;
  if (_faceCascadePromise) return _faceCascadePromise;
  _faceCascadePromise = loadFaceCascade();
  try { return await _faceCascadePromise; }
  finally { _faceCascadePromise = null; }
}
async function loadFaceCascade() {
  try {
    window._fcStage = 'scanner';
    if (!(await ensureScanner())) throw new Error('no_cv');
    window._fcStage = 'fetch';
    const res = await fetch('assets/vendor/haarcascade_frontalface_default.xml?v=20261211-1', { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error('cascade_fetch_' + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    window._fcStage = 'fs:' + buf.length;
    try { cv.FS_unlink('/face.xml'); } catch {}
    cv.FS_createDataFile('/', 'face.xml', buf, true, false, false);
    window._fcStage = 'load';
    const cc = new cv.CascadeClassifier();
    if (!cc.load('/face.xml') && !cc.load('face.xml')) throw new Error('cascade_load');
    window._fcObj = cc;
    _faceCascade = 'ok';
    window._fcStage = 'ok';
    return cc;
  } catch (e) { _faceCascade = 'failed'; window._fcStage = 'fail:' + (e && e.message || e); return null; }
}
function guessPose(master) {
  // 同期で軽く回す（OpenCV が使えない／カスケード未準備なら推定しない）
  if (!window.cv || !window._fcObj) { ensureFaceCascade(); return null; }
  const cv = window.cv;
  let src = null, small = null, gray = null, rgb = null, lab = null, mask = null, kernel = null, contours = null, hier = null;
  try {
    src = cv.imread(master);
    const scale = 712 / src.cols;
    small = new cv.Mat();
    cv.resize(src, small, new cv.Size(712, Math.round(src.rows * scale)), 0, 0, cv.INTER_AREA);
    const W = small.cols, H = small.rows;
    gray = new cv.Mat();
    cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
    // 顔検出（上部90%）
    const roi = gray.roi(new cv.Rect(0, 0, W, Math.round(H * 0.9)));
    const rects = new cv.RectVector();
    window._fcObj.detectMultiScale(roi, rects, 1.08, 4, 0, new cv.Size(30, 30), new cv.Size(0, 0));
    let face = 0, faceY = 1, faceTop = 0, faceTopY = 1;
    for (let i = 0; i < rects.size(); i++) {
      const r = rects.get(i);
      const hr = r.height / H, yr = r.y / H;
      if (hr > face) { face = hr; faceY = yr; }
      // 衣装の柄などを顔と誤検出することがあり、下方の誤検出が faceY を壊す。
      // 人物の顔は上部にある前提で、上部バンド（上端45%以内）にある候補を優先する。
      if (yr <= 0.45 && hr > faceTop) { faceTop = hr; faceTopY = yr; }
    }
    if (faceTop > 0) { face = faceTop; faceY = faceTopY; }
    rects.delete(); roi.delete();
    // 体bbox: 四隅の背景色（Lab）から離れた画素を人物とする
    rgb = new cv.Mat();
    cv.cvtColor(small, rgb, cv.COLOR_RGBA2BGR);
    lab = new cv.Mat();
    cv.cvtColor(rgb, lab, cv.COLOR_BGR2Lab);
    const d = lab.data;
    const samples = [];
    const pushPx = (x, y) => { const i = (y * W + x) * 3; samples.push([d[i], d[i + 1], d[i + 2]]); };
    for (let y = 2; y < 12; y += 3) for (let x = 2; x < 12; x += 3) { pushPx(x, y); pushPx(W - 1 - x, y); pushPx(x, H - 1 - y); pushPx(W - 1 - x, H - 1 - y); }
    const med = c => samples.map(s => s[c]).sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    const bg = [med(0), med(1), med(2)];
    mask = new cv.Mat(H, W, cv.CV_8UC1);
    const md = mask.data;
    const stripCut = Math.round(H * 0.93);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i3 = (y * W + x) * 3, i1 = y * W + x;
        const dist = Math.abs(d[i3] - bg[0]) + Math.abs(d[i3 + 1] - bg[1]) + Math.abs(d[i3 + 2] - bg[2]);
        md[i1] = (y < stripCut && dist > 42) ? 255 : 0;
      }
    }
    kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
    cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, kernel);
    contours = new cv.MatVector();
    hier = new cv.Mat();
    cv.findContours(mask, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let bodyW = 0, bodyH = 0;
    let best = -1, bestArea = 0;
    for (let i = 0; i < contours.size(); i++) {
      const a = cv.contourArea(contours.get(i));
      if (a > bestArea) { bestArea = a; best = i; }
    }
    if (best >= 0) {
      const r = cv.boundingRect(contours.get(best));
      bodyW = r.width / W; bodyH = r.height / H;
    }
    const aspect = bodyH > 0 ? bodyW / bodyH : 0;
    if (face >= 0.25) return { pose: 'ヨリ', conf: 'high' };
    // 顔が小さく上の方＝全身が写っている立ち姿。スカート等で体枠が横長でも座りと誤判定しない
    // （座りは顔の位置が下がる: 実測 face_y ヒキ0.05–0.12 / 座り0.16–0.32）
    if (face > 0 && face < 0.105 && faceY <= 0.13) return { pose: 'ヒキ', conf: 'med' };
    if (aspect >= 0.85 && bodyH > 0 && bodyH <= 0.80) return { pose: '座り', conf: 'med' };
    if (face >= 0.15) return { pose: 'チュウ', conf: 'med' };
    if (face > 0 || bodyH >= 0.5) return { pose: 'ヒキ', conf: 'med' };
    return null;
  } catch { return null; }
  finally {
    [src, small, gray, rgb, lab, mask, kernel, contours, hier].forEach(m => { try { m && m.delete(); } catch {} });
  }
}

/* ============ 分割位置の割り当て（元の写真の中での大体の位置） ============
   検出した四隅の重心を、行（段）と列に振り分けて「上段・左から2枚目」のような
   ラベルを作る。座標は元画像に対する 0..1 の正規化値、h は写真の高さ（同単位）。
   行の振り分けは重心 y のクラスタリングで、段の境目は写真の高さの中央値 ×0.55。
   写真が斜めに置かれても、段間の距離より段内の y のばらつきが小さい間は崩れない。
   戻り値は入力と同じ順で { row, col, rows, num, label }（row/col は 0 始まり、
   num は読み順の通し番号で 1 始まり）。 */
function assignPhotoPositions(entries) {
  if (!entries.length) return [];
  const hs = entries.map(e => e.h).filter(x => x > 0).sort((a, b) => a - b);
  const medH = hs.length ? hs[Math.floor(hs.length / 2)] : 0.1;
  const order = entries.map((e, i) => ({ e, i })).sort((a, b) => a.e.cy - b.e.cy);
  const rows = [];
  for (const o of order) {
    const row = rows[rows.length - 1];
    if (row && o.e.cy - row.cy <= 0.55 * medH) {
      row.items.push(o);
      row.cy = row.items.reduce((s, x) => s + x.e.cy, 0) / row.items.length;
    } else rows.push({ items: [o], cy: o.e.cy });
  }
  const rowName = (n, i) => n === 2 ? ['上段', '下段'][i]
    : n === 3 ? ['上段', '中段', '下段'][i] : `上から${i + 1}段目`;
  const out = new Array(entries.length);
  let num = 0;
  rows.forEach((row, ri) => {
    row.items.sort((a, b) => a.e.cx - b.e.cx);
    row.items.forEach((o, ci) => {
      const label = rows.length > 1 ? `${rowName(rows.length, ri)}・左から${ci + 1}枚目` : `左から${ci + 1}枚目`;
      out[o.i] = { row: ri, col: ci, rows: rows.length, num: ++num, label };
    });
  });
  return out;
}

/* 生写真の印字を既存の暗号化 OCR に送る。 */
async function openPhotoOCR(signal) {
  const endpoint = 'api/ocr.php?action=';
  const peer = await api(endpoint + 'pubkey', { signal, timeout: 18000 });
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const local = await crypto.subtle.generateKey(curve, false, ['deriveKey']);
  const serverKey = await crypto.subtle.importKey('jwk', peer, curve, false, []);
  const epk = await crypto.subtle.exportKey('jwk', local.publicKey);
  const key = await crypto.subtle.deriveKey({ name: 'ECDH', public: serverKey }, local.privateKey,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return async (canvas, layout = 'page') => {
    const image = await canvasToBlob(canvas);
    if (!image) throw new Error('ocr_image_unavailable');
    const iv = rand(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await image.arrayBuffer());
    const result = await api(endpoint + 'e2e', {
      method: 'POST', signal, timeout: 35000,
      body: JSON.stringify({ epk, iv: b64e(iv), ct: b64e(new Uint8Array(ct)), layout }),
    });
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(result.iv) }, key, b64d(result.ct));
    return JSON.parse(dec.decode(plain)).text?.trim() || '';
  };
}

function photoFooter(canvas, cropped) {
  const strip = document.createElement('canvas');
  const height = Math.max(1, Math.round(canvas.height * (cropped ? .25 : .38)));
  strip.width = canvas.width;
  strip.height = height;
  strip.getContext('2d').drawImage(canvas, 0, canvas.height - height, canvas.width, height, 0, 0, strip.width, height);
  return strip;
}

/** 通常の追加画面とガイドで共通のメンバー判定。候補は一人だけ写っている場合に限る。 */
async function detectPhotoMember(master, signal) {
  const c = downscaleCanvas(master, 1200);
  const blob = await canvasToBlob(c, 0.85);
  if (!blob) throw new Error('画像の変換に失敗しました。');
  const image = b64e(new Uint8Array(await blob.arrayBuffer()));
  if (signal?.aborted) return;
  const d = await api('../buddies-ai/vision/api?action=vision_judge_image', {
    method: 'POST', body: JSON.stringify({ image }), signal, timeout: 25000,
  });
  if (!d.ok) throw new Error(d.error || 'Hue Visionから判定結果を受け取れませんでした。');
  const faces = Array.isArray(d.faces) ? d.faces : [];
  if (faces.length !== 1) return;
  const top = (faces[0].top || [])[0];
  const name = String(faces[0].match || '').trim();
  if (!name) return;
  return { name, score: top?.cos ?? top?.score ?? null };
}
