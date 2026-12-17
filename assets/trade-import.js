'use strict';

function createPhotoTextReader(signal) {
  const importPoses = new Map([
    ['ヨリ', 'ヨリ'], ['寄リ', 'ヨリ'], ['チュウ', 'チュウ'], ['中', 'チュウ'],
    ['スワリ', '座り'], ['座リ', '座り'], ['ヒキ', 'ヒキ'], ['引キ', 'ヒキ'], ['コンプ', 'コンプ'],
  ]);
  const importPosePattern = 'ヨリ|寄り|チュウ|中|スワリ|座り|ヒキ|引き|コンプ';
  let importCatalog;

  function normalizeImport(text) {
    return normalizeJa(text)
      .replace(/[齋齊]/g, '斉').replace(/[邊邉]/g, '辺').replace(/廣/g, '広').replace(/遥/g, '遙')
      .replace(/[\s【】「」『』()・、。:：_-]+/g, '').replace(/桜坂46/g, '');
  }
  function findImportMember(line, members) {
    const full = members.filter(member => line.startsWith(member.key)).sort((a, b) => b.key.length - a.key.length);
    if (full.length) return { member: full[0], length: full[0].key.length };
    // 姓の略記を解決する。複数人が同じ語に該当する場合は人を選ばない。
    const prefix = line.match(/^[\p{Script=Han}々]{2,3}/u)?.[0];
    if (!prefix) return null;
    for (let length = prefix.length; length >= 2; length--) {
      const candidates = members.filter(member => member.key.startsWith(prefix.slice(0, length)));
      if (candidates.length) return candidates.length === 1 ? { member: candidates[0], length } : null;
    }
    return null;
  }
  function kindParts(value) {
    const text = normalizeImport(value).replace(/(?:^|[^0-9])([0-9]{2})年/g, (all, yy) => all.replace(yy + '年', '20' + yy + '年'))
      .replace(/ミュージックビデオ/g, 'mv').replace(/ブルー/g, '青').replace(/ホワイト/g, '白');
    return text.match(/(?:19|20)\d\d|mv|[青白赤黒緑黄]|[^0-9a-z青白赤黒緑黄]+|[a-z]+|\d+/g)
      ?.map(part => part.replace(/衣装|[「」()]/g, '').replace(/^年/, '')).filter(Boolean) || [];
  }
  function kindCandidates(value, kinds) {
    const key = normalizeImport(value);
    if (key.length < 2 || key === '不明') return [];
    const exact = kinds.filter(kind => kind.key === key);
    if (exact.length) return exact;
    const parts = kindParts(value);
    return parts.length ? kinds.filter(kind => parts.every(part => kind.parts.includes(part))) : [];
  }
  function parseImportPost(text, metadata, defaultSide) {
    const cards = [], issues = [];
    const members = metadata.members.map(m => ({ ...m, key: normalizeImport(m.name) }));
    const kinds = metadata.kinds.map(k => ({ ...k, key: normalizeImport(k.name), parts: kindParts(k.name).join('') }));
    const pattern = new RegExp(`(?:(\\d{1,2})\\s*[×x]\\s*)?(${importPosePattern})(?:\\s*(?:[×x]\\s*)?(\\d{1,2})(?![0-9]|\\s*[×x])\\s*(?:枚)?)?`, 'gi');
    let side = defaultSide, series = '';
    const add = (name, costume, pose, quantity, source) => {
      const key = normalizeImport(name);
      const candidates = key.length >= 2 && key !== '不明' ? members.filter(m => m.key.startsWith(key)) : [];
      const member = candidates.find(m => m.key === key) || (candidates.length === 1 ? candidates[0] : null);
      const options = kindCandidates(costume, kinds);
      cards.push({ side, member, kind: options.length === 1 ? options[0] : null, name, costume,
        pose: importPoses.get(normalizeJa(pose)) || pose, quantity, source });
    };
    for (const raw of text.normalize('NFKC').split(/\r?\n/)) {
      let line = raw.trim().replace(/^[•●○◆■※▶\-]+\s*/, '');
      if (!line || /^(?:https?:|@\w|連絡先|公演案内|櫻坂46\s*生写真|郵送で交換)/i.test(line)) continue;
      const heading = line.match(/^(?:[【\[〈]\s*(譲り?|求め?|提供|希望)\s*[】\]〉]|(譲り?|求め?|提供|希望)(?=\s|:|$))\s*:?\s*/);
      if (heading) {
        side = /^(譲|提供)/.test(heading[1] || heading[2]) ? 'give' : 'want';
        line = line.slice(heading[0].length);
        if (!line) continue;
      }
      if ((line.match(/\t/g) || []).length >= 3 || (line.match(/,/g) || []).length >= 3) {
        const columns = line.includes('\t') ? line.split('\t') : line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
        const [name, costume, pose, qty, category] = columns.map(value => value.trim().replace(/^"(.*)"$/, '$1').replace(/""/g, '"'));
        if (name === 'メンバー' && qty === '枚数') continue;
        if (![4, 5].includes(columns.length) || (columns.length === 5 && category !== 'カタログ')
            || !pose || !/^[1-9]\d{0,5}$/.test(qty)) issues.push(raw);
        else add(name, costume, pose, Number(qty), raw);
        continue;
      }
      // 「中嶋」の中をポーズとして切り出さない。
      const row = line.match(/^(.+?)(?:(\d{1,2})\s*[×x]\s*)?(ヨリ|寄り|チュウ|スワリ|座り|ヒキ|引き|コンプ|中(?=\s|\d|$))/iu);
      if (!row) { series = line; continue; }
      const prefix = normalizeImport(row[1]);
      const member = findImportMember(prefix, members);
      const suffix = member ? prefix.slice(member.length) : '';
      const name = member ? prefix.slice(0, member.length) : row[1].trim();
      const poseText = line.slice(row[1].length);
      const selected = [...poseText.matchAll(pattern)];
      const remainder = poseText.replace(pattern, '').replace(/[\s・、,\/／＋+&。枚()]+/g, '');
      if (!selected.length || remainder || selected.some(m => (m[1] && m[3]) || Number(m[1] || m[3] || 1) < 1)) {
        issues.push(raw);
        continue;
      }
      for (const m of selected) add(name, suffix || series, m[2], Number(m[1] || m[3] || 1), raw);
    }
    return { cards, issues };
  }

  // 同じ見出し・姓の未確定分を一度の選択でまとめて補う。
  async function resolveMissing(cards, metadata, signal, retry = false) {
    const groups = new Map();
    for (const card of cards) {
      for (const [field, raw] of [['member', card.name], ['kind', card.costume]]) {
        if (card[field] && !retry) continue;
        const key = field + ':' + raw + (retry ? ':' + card.name + ':' + card.costume : '');
        if (!groups.has(key)) groups.set(key, { field, raw, items: [] });
        groups.get(key).items.push(card);
      }
    }
    if (!groups.size || !signal || signal.aborted) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'drive-popup photo-resolve';
    const title = document.createElement('h2');
    title.textContent = retry ? '組み合わせを確認' : 'カタログから選択';
    dialog.setAttribute('aria-label', title.textContent);
    const hint = document.createElement('p');
    hint.textContent = retry ? '該当するポーズがありません。名前や衣装を選び直せます。' :
      '一致先を特定できなかった項目です。同じ表記の写真にまとめて適用します。未選択の分は読み込みません。';
    dialog.append(title, hint);
    const choices = [];
    for (const { field, raw, items } of groups.values()) {
      const member = field === 'member';
      const all = member ? metadata.members : metadata.kinds;
      const tokens = member ? [normalizeImport(raw)] : kindParts(raw);
      const ranked = all.map(item => ({ item, score: tokens.filter(t => normalizeImport(item.name).includes(t)).length }))
        .sort((a, b) => b.score - a.score);
      const panel = document.createElement('section');
      const label = document.createElement('strong');
      label.textContent = (member ? 'メンバー' : '衣装') + '「' + (raw || '不明') + '」';
      const summary = document.createElement('p');
      summary.className = 'muted';
      summary.textContent = [...new Set(items.map(c => (member ? c.costume : c.name) + ' ' + c.pose + '×' + c.quantity))].join('、');
      const search = document.createElement('input');
      search.type = 'search';
      search.placeholder = member ? '名前を検索' : '衣装名や年を検索';
      search.setAttribute('aria-label', label.textContent + 'を検索');
      const select = document.createElement('select');
      select.setAttribute('aria-label', label.textContent + 'の候補');
      const populate = () => {
        const words = search.value.trim().split(/\s+/).map(normalizeImport);
        select.replaceChildren(new Option('選択しない', ''));
        for (const { item } of ranked) {
          if (words.every(word => normalizeImport(item.name).includes(word))) select.add(new Option(item.name, item.id));
        }
        if (select.options.length === 1) select.options[0].text = '該当なし（未選択）';
      };
      populate();
      if (retry) select.value = String(items[0][field].id);
      search.addEventListener('input', populate);
      choices.push(() => {
        const value = all.find(item => String(item.id) === select.value);
        for (const card of items) card[field] = value || null;
      });
      panel.append(label, summary, search, select);
      dialog.append(panel);
    }
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'btn primary block';
    apply.textContent = '選択を反映して照合';
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'btn ghost block';
    skip.textContent = '一致した写真だけで続ける';
    dialog.append(apply, skip);
    document.body.append(dialog);
    await new Promise(resolve => {
      const finish = () => {
        signal.removeEventListener('abort', finish);
        if (dialog.open) dialog.close();
        resolve();
      };
      apply.onclick = () => { choices.forEach(fn => fn()); finish(); };
      skip.onclick = finish;
      signal.addEventListener('abort', finish, { once: true });
      dialog.addEventListener('close', finish, { once: true });
      dialog.showModal();
    });
    dialog.remove();
  }
  function getImportCatalog() {
    importCatalog ||= Promise.all([
      api('api/catalog.php?action=members'), api('api/catalog.php?action=kinds'),
    ]).then(([members, kinds]) => ({ members: members.members, kinds: kinds.kinds })).catch(err => {
      importCatalog = null;
      throw err;
    });
    return importCatalog;
  }
  async function matchImportPost(text, defaultSide) {
    const metadata = await getImportCatalog();
    const { cards, issues } = parseImportPost(text, metadata, defaultSide);
    await resolveMissing(cards, metadata, signal);
    const combos = new Map();
    const rows = new Map();
    const valid = card => card.kind && card.member;
    const keyFor = card => card.member.id + ':' + card.kind.id;
    const posesFor = card => (combos.get(keyFor(card)) || []).filter(p =>
      card.pose === 'コンプ' || normalizeImport(p.pose) === normalizeImport(card.pose));
    async function loadGroups(cards) {
      // 衣装やメンバーを共有する行をまとめ、組み合わせ数にかかわらず照合する。
      const members = new Set(cards.map(card => card.member.name));
      const kinds = new Set(cards.map(card => card.kind.name));
      const byKind = kinds.size <= members.size;
      const names = [...(byKind ? kinds : members)];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, names.length) }, async () => {
        while (next < names.length) {
          const name = names[next++];
          const params = new URLSearchParams(byKind ? { action: 'kind_members', kind: name } : { action: 'member_kinds', member: name });
          const { groups } = await api('api/catalog.php?' + params);
          for (const group of groups) combos.set(group.member_id + ':' + group.kind_id, group.poses);
        }
      }));
    }
    await loadGroups(cards.filter(valid));
    const missing = cards.filter(card => valid(card) && !posesFor(card).length);
    if (missing.length && signal) {
      await resolveMissing(missing, metadata, signal, true);
      await loadGroups(missing.filter(valid));
    }
    for (const card of cards) {
      if (!valid(card)) { issues.push(card.source); continue; }
      const poses = posesFor(card);
      if (!poses.length) { issues.push(card.source); continue; }
      for (const pose of poses) {
        const photo = { ...pose, member_name: card.member.name, kind_name: card.kind.name };
        const rowKey = card.side + ':' + pose.catalog_id;
        const current = rows.get(rowKey);
        if (current) current.quantity += card.quantity;
        else rows.set(rowKey, { side: card.side, choices: [photo], selected: photo.catalog_id, quantity: card.quantity });
      }
    }
    return { rows: [...rows.values()], issues: [...new Set(issues)] };
  }

  return { matchImportPost, parseImportPost };
}

function mountTradeImport(view, { getDraft, getStock, photoLabel, renderPicked, renderGiveOptions, confirmLastTradeCopy, tradeElement, syncImportCount }) {
  const { $, active, signal } = view;

  let importJob = 0;
  const { matchImportPost } = createPhotoTextReader(signal);
  mountPhotoCsvGuide($('#import-ai'), true);
  async function importImageCanvas(file, size) {
    const url = URL.createObjectURL(file);
    try { return downscaleCanvas(makeMasterCanvas(await loadImg(url)), size); }
    finally { URL.revokeObjectURL(url); }
  }
  async function scanImportPhotos(files, side, readOCR, job) {
    const rows = [];
    const issues = [];
    let attempted = 0;
    for (const file of files.slice(0, 10)) {
      if (job !== importJob) break;
      try {
        const source = await importImageCanvas(file, 2000);
        const { quads, quad } = await detectQuadFull(source);
        const detected = quads?.length ? quads : quad ? [quad] : [];
        const frames = detected.length ? detected : [null];
        if (detected.length) await ensureFaceCascade();
        for (const [index, frame] of frames.entries()) {
          if (job !== importJob) break;
          if (++attempted > 20) { issues.push('一度に読み取れる生写真は20枚までです。残りは分けて読み取ってください。'); return { rows, issues }; }
          const label = file.name + (frames.length > 1 ? ' #' + (index + 1) : '');
          $('#import-status').textContent = `生写真を読み取っています…（${attempted}枚目）`;
          try {
            const canvas = frame ? warpCard(source, frame, 890, 1270) : downscaleCanvas(source, 1500);
            let text = await readOCR(photoFooter(canvas, !!frame), 'block');
            let result = text ? await post('api/match.php', { text: text.slice(0, 150) }) : null;
            if (!result?.groups.length) {
              const full = await readOCR(canvas);
              if (full && full !== text) {
                text = full;
                result = await post('api/match.php', { text: text.slice(0, 150) });
              }
            }
            const { groups = [], auto } = result || {};
            const choices = groups.slice(0, 4).flatMap(g => g.poses.map(p => ({
              ...p, member_name: g.member_name, kind_name: g.kind_name,
            })));
            if (!choices.length) { issues.push(label + '：' + (text || '文字を読み取れませんでした')); continue; }
            const guess = frame ? guessPose(canvas) : null;
            const top = groups[0].poses;
            const suggestion = auto && (top.length === 1 ? top[0] : top.find(p => p.pose === guess?.pose));
            rows.push({
              side, choices, selected: suggestion?.catalog_id, quantity: 1, source: label,
              image: downscaleCanvas(canvas, 170).toDataURL('image/jpeg', .75),
            });
          } catch { issues.push(label + '：画像の照合に失敗しました'); }
        }
      } catch { issues.push(file.name + '：画像を開けませんでした'); }
    }
    if (files.length > 10) issues.push('一度に選べる画像は10ファイルまでです。残りは分けて読み取ってください。');
    return { rows, issues };
  }

  let importRows = [];
  function showImportIssues(issues) {
    const list = $('#import-issues');
    list.replaceChildren(...issues.map(issue => tradeElement('li', issue)));
    $('#import-unread').classList.toggle('hidden', !issues.length);
    $('#import-unread').open = !!issues.length;
  }
  function showImportRows({ rows, issues }) {
    importRows = rows;
    const list = $('#import-results');
    list.replaceChildren();
    const update = () => { $('#import-apply').disabled = !rows.some(row => row.selected); };
    for (const row of rows) {
      const li = tradeElement('li', '', 'trade-import-row');
      const label = tradeElement('label', '', 'field-label');
      const direction = row.side === 'give' ? '譲' : '求';
      label.textContent = direction + ' ・ ' + row.quantity + '枚' + (row.source ? ' ・ ' + row.source : '');
      const select = tradeElement('select');
      select.append(new Option('取り込まない／候補を選ぶ', ''));
      for (const card of row.choices) select.append(new Option(photoLabel(card), card.catalog_id));
      select.value = row.selected || '';
      select.addEventListener('change', () => {
        row.selected = Number(select.value) || null;
        update();
      });
      label.append(select);
      if (row.image) {
        const img = tradeElement('img');
        img.alt = '読み取った生写真';
        img.src = row.image;
        li.append(img);
      }
      li.append(label);
      list.append(li);
    }
    showImportIssues(issues);
    update();
  }
  async function runTradeImport(work) {
    const job = ++importJob;
    $('.ai-photo-output')?.remove();
    const status = $('#import-status');
    showImportRows({ rows: [], issues: [] });
    status.textContent = '読み取っています…';
    try {
      const result = await work(job);
      if (job !== importJob || !result) return;
      showImportRows(result);
      status.textContent = result.rows.length
        ? `候補 ${result.rows.length}件。内容と枚数を確認してください。`
        : '一致する写真を特定できませんでした。確認が必要な行や画像を見直してください。';
    } catch (err) {
      if (job === importJob) status.textContent = '読み取れませんでした。' + friendlyError(err);
    }
  }

  $('#import-ai').addEventListener('click', async () => {
    const button = $('#import-ai');
    const input = $('#import-text');
    const source = input.value;
    if (!source.trim()) { $('#import-status').textContent = '整形する文章を入力してください。'; return; }
    const side = $('#import-side').value;
    const job = ++importJob;
    showImportRows({ rows: [], issues: [] });
    button.disabled = true;
    $('#import-status').textContent = 'Buddies AIで整形しています…';
    try {
      const formatted = await formatPhotoText(source, side, signal);
      if (job !== importJob || !active()) return;
      if (input.value !== source || $('#import-side').value !== side) {
        $('#import-status').textContent = '入力内容が変わりました。もう一度照合してください。';
        return;
      }
      await runTradeImport(() => {
        showFormattedText(button, formatted);
        return matchImportPost(formatted, side);
      });
    } catch (err) {
      if (job !== importJob || !active()) return;
      await runTradeImport(() => matchImportPost(source, side));
      if (job + 1 === importJob) $('#import-status').textContent = err.message + ' 原文で照合しました。' + $('#import-status').textContent;
    } finally { button.disabled = false; }
  });
  function resetTextPreview() {
    importJob++;
    $('.ai-photo-output')?.remove();
    showImportRows({ rows: [], issues: [] });
    $('#import-status').textContent = '';
  }
  $('#import-text').addEventListener('input', resetTextPreview);
  $('#import-side').addEventListener('change', resetTextPreview);
  $('#import-read-text').addEventListener('click', () => {
    const text = $('#import-text').value.trim();
    if (!text) { $('#import-status').textContent = '譲・求の文面を貼り付けてください。'; return; }
    const side = $('#import-side').value;
    runTradeImport(() => matchImportPost(text, side));
  });
  $('#import-choose-screenshot').addEventListener('click', () => $('#import-screenshot').click());
  $('#import-choose-photos').addEventListener('click', () => $('#import-photos').click());
  $('#import-screenshot').addEventListener('change', event => {
    const file = event.target.files[0];
    const side = $('#import-side').value;
    event.target.value = '';
    if (!file) return;
    runTradeImport(async job => {
      await ensurePhotoScan();
      const readOCR = await openPhotoOCR();
      const text = await readOCR(await importImageCanvas(file, 2000));
      if (job !== importJob) return null;
      if (!text) return { rows: [], issues: ['文字を読み取れませんでした。文面を直接貼り付けて照合できます。'] };
      const target = $('#import-text');
      target.value = text.slice(0, 6000);
      if (syncImportCount) syncImportCount();
      return matchImportPost(target.value, side);
    });
  });
  $('#import-photos').addEventListener('change', event => {
    const files = [...event.target.files];
    const side = $('#import-side').value;
    event.target.value = '';
    if (files.length) runTradeImport(async job => { await ensurePhotoScan(); return scanImportPhotos(files, side, await openPhotoOCR(), job); });
  });
  $('#import-apply').addEventListener('click', async () => {
    $('#import-apply').disabled = true;
    const draft = getDraft();
    const stock = getStock();
    const additions = new Map();
    for (const row of importRows) {
      if (!row.selected) continue;
      const card = row.choices.find(choice => Number(choice.catalog_id) === Number(row.selected));
      if (!card) continue;
      const key = row.side + ':' + card.catalog_id;
      const previous = additions.get(key);
      if (previous) previous.quantity += row.quantity;
      else additions.set(key, { side: row.side, card, quantity: row.quantity });
    }

    const issues = [...$('#import-issues').children].map(li => li.textContent);
    let added = 0;
    for (const { side, card, quantity } of additions.values()) {
      const id = Number(card.catalog_id);
      const current = draft[side].get(id);
      const label = photoLabel(card);
      const nextQuantity = Math.max(current?.quantity || 0, quantity);
      if (draft[side === 'give' ? 'want' : 'give'].has(id)) { issues.push(label + '：譲・求でダブり'); continue; }
      if (!current && draft[side].size >= 30) { issues.push(label + '：募集に入れられるのは片側30種まで'); continue; }
      if (quantity > 99 || (side === 'give' && (stock.get(id)?.quantity || 0) < nextQuantity)) {
        issues.push(label + (quantity > 99 ? '：1種99枚まで' : '：譲に指定した枚数が所持枚数を超えています'));
        continue;
      }
      if (side === 'give' && nextQuantity > (current?.quantity || 0) && !await confirmLastTradeCopy(card, nextQuantity)) {
        issues.push(label + '：最後の1枚が含まれるため追加を取り消しました');
        continue;
      }
      if (!active() || draft !== getDraft() || $('#trade-editor').classList.contains('hidden')) return;
      draft[side].set(id, { ...card, catalog_id: id, quantity: nextQuantity });
      added++;
    }
    renderPicked('give');
    renderPicked('want');
    renderGiveOptions();
    showImportIssues([...new Set(issues)]);
    $('#import-status').textContent = added ? `${added}件を募集に反映しました。下の譲・求から確認できます。` : '募集に反映できる候補がありませんでした。';
    $('#import-results').replaceChildren();
    $('#import-apply').disabled = true;
    if (added) $('#give-title').scrollIntoView({ block: 'start' });
  });
  $('#trade-editor').addEventListener('reset', () => {
    importJob++;
    $('.ai-photo-output')?.remove();
    showImportRows({ rows: [], issues: [] });
    $('#import-status').textContent = '';
  });
  $('#trade-cancel').addEventListener('click', () => { importJob++; });
  signal.addEventListener('abort', () => { importJob++; }, { once: true });
}

function mountPhotoCsvGuide(button, trade) {
  const header = 'メンバー,種別,ポーズ,枚数';
  const example = (trade ? '【譲】' : '') + '佐藤,元凶 MV 青,ヨリ,1';
  const prompt = [
    '次の櫻坂46の生写真メモを、ヘッダー付きCSVだけに変換してください。説明やコードブロックは不要です。',
    header,
    '衣装の見出しは次の見出しまで適用し、年・色・MVなどの区別を残してください。略称や姓は推測で補わないでください。',
    'ポーズごとに1行に分割し、ヨリ・チュウ・座り・ヒキ・コンプに統一。枚数は半角整数、省略時は1。カンマを含む値はダブルクォートで囲んでください。',
    trade ? 'メンバー名の先頭に【譲】または【求】を付けて元の区分を維持してください。' : '欲しい写真（求）は含めず、所持している写真だけを出力してください。',
    '変換するメモを以下に貼り付けます。', '',
  ].join('\n');
  const guide = document.createElement('details');
  guide.className = 'formatted-photo-text';
  const summary = document.createElement('summary');
  summary.textContent = 'ChatGPTなどでCSVを作る方法';
  const intro = document.createElement('p');
  intro.textContent = '依頼文をコピーし、個人情報を除いたメモを末尾に足してChatGPTなどに送ります。返ってきたCSVを上の入力欄に貼り付け、' + (trade ? '「文面を照合する」' : '「そのまま照合」') + 'を押してください。';
  const preview = document.createElement('textarea');
  preview.readOnly = true;
  preview.rows = 3;
  preview.setAttribute('aria-label', 'CSVの記入例');
  preview.value = header + '\n' + example;
  const note = document.createElement('p');
  note.setAttribute('role', 'status');
  guide.append(summary, intro, preview);
  for (const [title, text] of [['CSV雛形をコピー', header + '\n'], ['依頼文をコピー', prompt]]) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn block';
    copy.textContent = title;
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(text); note.textContent = 'コピーしました。'; }
      catch { preview.value = text; preview.focus(); preview.select(); note.textContent = '選択した内容をコピーしてください。'; }
    };
    guide.append(copy);
  }
  guide.append(note);
  button.after(guide);
}

async function formatPhotoText(source, side, signal) {
  if (!source.trim()) throw new Error('整形する文章を入力してください。');
  if ([...source].length > 6000) throw new Error('AI整形は6,000文字以内で入力してください。');
  const response = await fetch('api/photo-format.php', {
    method: 'POST', credentials: 'same-origin', signal: withTimeout(26000, signal),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: source, side }),
  });
  const result = await response.json().catch(() => null);
  if (response.status === 429) throw new Error('AIが混み合っています。少し待って再度お試しください。');
  if (!response.ok) throw new Error('AI整形を利用できません。');
  const lines = String(result?.formatted || '').trim().split(/\r?\n/);
  if (lines.some(line => !/^【[譲求]】[^\t]+\t[^\t]+\t(?:ヨリ|チュウ|ヒキ|座り|コンプ)\t[1-9]\d{0,2}$/.test(line))) {
    throw new Error('AIの回答を所定の形式で読み取れませんでした。');
  }
  return lines.join('\n');
}

function showFormattedText(button, text) {
  button.nextElementSibling?.closest('.ai-photo-output')?.remove();
  const details = document.createElement('details');
  details.className = 'formatted-photo-text ai-photo-output';
  const label = document.createElement('summary');
  label.textContent = 'AIの整形結果を確認';
  const output = document.createElement('textarea');
  output.readOnly = true;
  output.rows = 5;
  output.setAttribute('aria-label', '整形結果');
  output.value = text;
  details.append(label, output);
  button.after(details);
}
