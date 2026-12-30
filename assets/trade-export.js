'use strict';

/**
 * 募集画像の組版。メンバー順と衣装順で同じ計測・改ページ処理を使う。
 * 先に行を全部計測し、描画用キャンバスはページごとに解放できるようにする。
 */
function tradeExportPages(options, compact = false) {
  const { listing, photos, avatar, code, handoff, conditions, mode, theme, includeNote, includeAccount, side, portrait } = options;
  const palette = {
    sakura: ['#ffecf2', '#fff6ef', '#aa2858', '#ffd2e3', '#38263b'],
    mint: ['#dcf7f0', '#fff8e4', '#186858', '#b2e9d9', '#173d3b'],
    night: ['#343044', '#19192b', '#ffb5d2', '#5b4463', '#fff5fe'],
  };
  const [sky, base, accent, tint, ink] = palette[theme] || palette.sakura;
  const dark = theme === 'night';
  const paper = dark ? '#393649' : '#ffffff';
  const muted = dark ? '#d3cbe1' : '#716676';
  const line = dark ? '#514c64' : '#efe9ef';
  const give = dark ? ['#57364c', '#ffb4cf'] : ['#ffebf1', '#ac2359'];
  const want = dark ? ['#2d4464', '#a2d2ff'] : ['#e8f3ff', '#2466a6'];
  const family = getComputedStyle(document.body).fontFamily || 'sans-serif';
  const font = (size, weight = 600) => weight + ' ' + size + 'px ' + family;
  const measure = document.createElement('canvas').getContext('2d');
  const width = 1080;
  const margin = 46;
  const inner = width - 2 * margin;
  const wrap = (text, size, max, weight = 600) => {
    measure.font = font(size, weight);
    const lines = [];
    for (const p of String(text).split('\n')) {
      let run = '';
      for (const ch of p) {
        if (run && measure.measureText(run + ch).width > max) { lines.push(run); run = ''; }
        run += ch;
      }
      lines.push(run);
    }
    return lines;
  };
  const maxHeight = portrait ? 1350 : 1810;
  const textWidth = inner - (code ? 214 : 0);
  const delivery = wrap(handoff, 32, textWidth, 750);
  const header = Math.max(code ? 256 : 222, delivery.length >= 2 ? 264 : 0);
  // 長い公演名や複数日程を省略しない。見出しに入らない分もメモに残す。
  const notes = [delivery.length > 2 && handoff, conditions, includeNote && listing.note].filter(Boolean);
  const footer = 104;
  const pad = 23;
  const limit = maxHeight - header - footer;
  const pageSet = [];
  const newPage = () => {
    const next = { blocks: [], used: 0 };
    pageSet.push(next);
    return next;
  };
  let page = newPage();

  // 1行に収まらない特殊ポーズも読みやすい幅の列で出す。
  function addTable(type, cards, last) {
    if (!cards.length) return;
    const standard = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
    const extras = [...new Set(cards.map(c => c.pose).filter(p => !standard.includes(p)))];
    const poses = [...standard, ...extras];
    for (let offset = 0; offset < poses.length; offset += 5) {
      const cols = poses.slice(offset, offset + 5);
      const groups = new Map();
      for (const card of cards) {
        if (!cols.includes(card.pose)) continue;
        const [group, title] = mode === 'kind' ? [card.kind_name, card.member_name] : [card.member_name, card.kind_name];
        if (!groups.has(group)) groups.set(group, new Map());
        const rows = groups.get(group);
        if (!rows.has(title)) rows.set(title, new Map());
        rows.get(title).set(card.pose, card);
      }
      const labelWidth = cols.length > 3 ? 392 : 440;
      const step = (inner - labelWidth - pad) / cols.length;
      const columnLabels = cols.map(name => wrap(name, 28, step - 6, 700));
      const tableHeader = Math.max(compact ? 70 : 82, 32 + Math.max(...columnLabels.map(label => label.length)) * 35);
      let block;
      let remaining = [...groups.values()].reduce((total, group) => total + group.size, 0);
      for (const [group, entries] of groups) {
        const groupLines = wrap(group, 32, inner - 2 * pad, 750);
        const band = (compact ? 12 : 20) + groupLines.length * 42;
        for (const [name, values] of entries) {
          const labels = wrap(name, 28, labelWidth - 2 * pad);
          const illustrated = type === 'give' && [...values.values()].some(card => photos.has(Number(card.catalog_id)));
          const height = Math.max(illustrated ? 198 : compact ? 66 : 80, labels.length * 38 + (compact ? 26 : 30));
          const need = height + (block?.last === group ? 0 : band) + (block ? 0 : tableHeader + 20);
          remaining--;
          // 短い備考だけの最終ページを避け、写真と一緒に読めるようにする。
          const tail = last && offset + 5 >= poses.length && remaining === 0 && compact ? noteRoom : 0;
          if (page.used && page.used + need + tail > limit) { page = newPage(); block = null; }
          if (!block) {
            block = { type, cols, columnLabels, labelWidth, step, tableHeader, rows: [], height: tableHeader };
            page.blocks.push(block);
            page.used += tableHeader + 20;
          }
          const showGroup = block.last !== group;
          const total = height + (showGroup ? band : 0);
          block.rows.push({ values, labels, groupLines: showGroup ? groupLines : [], band: showGroup ? band : 0, height });
          block.last = group;
          block.height += total;
          page.used += total;
        }
      }
    }
  }
  const lines = notes.flatMap(note => wrap(note, 28, inner - pad * 2));
  const noteRoom = lines.length ? 98 + Math.min(4, lines.length) * 42 : 0;
  if (side !== 'want') addTable('give', listing.give, side === 'give' || !listing.want.length);
  if (side !== 'give') addTable('want', listing.want, true);
  if (lines.length) {
    if (!compact && page.used + noteRoom > limit) return tradeExportPages(options, true);
    while (lines.length) {
      if (page.used + 140 > limit) page = newPage();
      const group = lines.splice(0, Math.max(1, Math.floor((limit - page.used - 98) / 42)));
      const height = 78 + group.length * 42;
      page.blocks.push({ type: 'note', lines: group, height });
      page.used += height + 20;
    }
  }

  return pageSet.map(({ blocks, used }, pageIndex) => () => {
    const height = portrait ? maxHeight : header + used + footer;
    const canvas = document.createElement('canvas');
    const scale = photos.size ? 2 : 1;
    canvas.width = scale * width;
    canvas.height = scale * height;
    const c = canvas.getContext('2d');
    c.scale(scale, scale);
    c.imageSmoothingQuality = 'high';
    c.textBaseline = 'middle';
    function roundedPath(x, y, w, h, radius) {
      c.beginPath();
      if (c.roundRect) { c.roundRect(x, y, w, h, radius); return; }
      const r = Math.min(w / 2, h / 2, radius);
      c.moveTo(x + r, y);
      c.arcTo(x + w, y, x + w, y + h, r);
      c.arcTo(x + w, y + h, x, y + h, r);
      c.arcTo(x, y + h, x, y, r);
      c.arcTo(x, y, x + w, y, r);
      c.closePath();
    }
    function box(x, y, w, h, radius, fill) {
      c.fillStyle = fill;
      if (!radius) { c.fillRect(x, y, w, h); return; }
      roundedPath(x, y, w, h, radius);
      c.fill();
    }
    function text(value, x, y, size, color = ink, weight = 600, align = 'left', max = 0) {
      c.fillStyle = color;
      c.textAlign = align;
      c.font = font(size, weight);
      let str = String(value);
      if (max && c.measureText(str).width > max) {
        const chars = [...str];
        while (chars.length && c.measureText(chars.join('') + '…').width > max) chars.pop();
        str = chars.join('') + '…';
      }
      c.fillText(str, x, y);
    }
    function picture(img, x, y, w, h, radius, cover = false) {
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      const ratio = (cover ? Math.max : Math.min)(w / iw, h / ih);
      const pw = iw * ratio, ph = ih * ratio;
      c.save();
      roundedPath(x, y, w, h, radius);
      c.clip();
      c.drawImage(img, x + (w - pw) / 2, y + (h - ph) / 2, pw, ph);
      c.restore();
    }
    function blossom(x, y, r, color) {
      c.save();
      c.translate(x, y);
      c.fillStyle = color;
      for (let i = 0; i < 5; i++) {
        c.beginPath();
        c.moveTo(0, -r * .1);
        c.bezierCurveTo(-r * .64, -r * .58, -r * .36, -r, -r * .12, -r);
        c.quadraticCurveTo(0, -r * .74, r * .12, -r);
        c.bezierCurveTo(r * .36, -r, r * .64, -r * .58, 0, -r * .1);
        c.fill();
        c.rotate(Math.PI * .4);
      }
      c.restore();
    }
    const gradient = c.createLinearGradient(0, 0, width * .6, height);
    gradient.addColorStop(0, sky);
    gradient.addColorStop(1, base);
    box(0, 0, width, height, 0, gradient);
    blossom(width - 155, 19, 183, tint);
    const iconX = margin, iconY = 45;
    if (includeAccount && avatar) picture(avatar, iconX, iconY, 90, 90, 45, true);
    else { box(iconX, iconY, 90, 90, 32, paper); blossom(iconX + 45, iconY + 46, 30, accent); }
    const max = textWidth - 115;
    text('生写真トレード', margin + 114, 60, 44, ink, 800);
    const account = includeAccount ? [listing.contact ? '@' + listing.contact : '', listing.alias].filter(Boolean).join('  ') : '';
    text(account || '櫻坂46', margin + 115, 116, 30, muted, 650, 'left', max);
    delivery.slice(0, 2).forEach((value, i) => {
      const line = i === 1 && delivery.length > 2 ? value + '…' : value;
      text(line, margin, 179 + i * 42, 32, accent, 750, 'left', textWidth);
    });
    if (code) {
      const unit = Math.floor(188 / (code.size + 8));
      const dim = unit * code.size;
      const x0 = width - margin - 188, y0 = 23;
      box(x0, y0, 188, 188, 22, '#ffffff');
      const x = x0 + Math.floor((188 - dim) / 2), y = y0 + Math.floor((188 - dim) / 2);
      c.fillStyle = '#211a2e';
      for (let row = 0; row < code.size; row++) {
        for (let col = 0; col < code.size; col++) {
          if (code.dark(row, col)) c.fillRect(x + col * unit, y + row * unit, unit, unit);
        }
      }
      text('募集を見る', x0 + 94, 227, 21, muted, 650, 'center');
    }

    let y = header;
    for (const block of blocks) {
      box(margin, y, inner, block.height, 31, paper);
      if (block.type === 'note') {
        text('交換条件・メモ', margin + pad, y + 40, 27, accent, 750);
        block.lines.forEach((str, i) => text(str, margin + pad, y + 82 + i * 42, 28));
        y += block.height + 20;
        continue;
      }
      const isGive = block.type === 'give';
      const [pale, pen] = isGive ? give : want;
      const center = i => margin + block.labelWidth + (i + .5) * block.step;
      const centerY = y + block.tableHeader / 2;
      box(margin + pad, centerY - 26, 67, 52, 19, pale);
      text(isGive ? '譲' : '求', margin + pad + 34, centerY, 30, pen, 800, 'center');
      text(isGive ? '譲る写真' : '求める写真', margin + pad + 85, centerY, 31, ink, 750);
      block.columnLabels.forEach((lines, i) => {
        lines.forEach((str, j) => text(str, center(i), centerY + 35 * (j - (lines.length - 1) / 2), 28, muted, 700, 'center'));
      });
      y += block.tableHeader;
      for (const { groupLines, band, labels, values, height: rowHeight } of block.rows) {
        if (band) {
          box(margin + 10, y, inner - 20, band, 16, pale);
          groupLines.forEach((str, j) => text(str, margin + pad, y + (band - groupLines.length * 42) / 2 + 21 + j * 42, 32, pen, 750));
          y += band;
        } else box(margin + pad, y, inner - pad * 2, 2, 0, line);
        const cy = y + rowHeight / 2;
        labels.forEach((str, j) => text(str, margin + pad, cy + (j - (labels.length - 1) / 2) * 38, 28));
        block.cols.forEach((pose, i) => {
          const x = center(i);
          const card = values.get(pose);
          if (!card) { box(x - 11, cy - 2, 22, 4, 2, line); return; }
          if (isGive) {
            const img = photos.get(Number(card.catalog_id));
            const baseline = img ? y + rowHeight - 34 : cy;
            if (img) picture(img, x - 47, y + 11, 94, 130, 12);
            box(x - 34, baseline - 25, 68, 50, 19, pale);
            text(card.quantity, x, baseline, 32, pen, 750, 'center');
          } else {
            box(x - 23, cy - 23, 46, 46, 23, pale);
            box(x - 17, cy - 17, 34, 34, 17, pen);
            box(x - 11, cy - 11, 22, 22, 11, paper);
            if (card.priority) text('★', x + 26, cy - 17, 29, dark ? '#ffd26b' : '#aa6415', 700, 'center');
          }
        });
        y += rowHeight;
      }
      y += 20;
    }
    const cy = height - 54;
    blossom(margin + 18, cy, 17, accent);
    text('櫻フォト', margin + 47, cy, 28, accent, 800);
    const legend = side !== 'give' && listing.want.some(card => card.priority) ? '★ 優先　' : '';
    text(legend + (mode === 'kind' ? '衣装ごと' : 'メンバーごと'), width / 2, cy, 25, muted, 600, 'center');
    text((pageIndex + 1) + ' / ' + pageSet.length, width - margin, cy, 27, muted, 750, 'right');
    return canvas;
  });
}
