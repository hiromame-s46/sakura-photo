'use strict';
/* 会場モード: 公演会場など電波が不安定な場所で、手元の「譲れる」「探している」写真を
   すぐ確認し、トレード相手に見せる／投稿文として書き出すための全画面シート。
   端末に保存した一覧（continuity.js の snapshot）を先に描き、通信できれば最新に差し替える。 */
(() => {
  const POSE_ORDER = ['ヨリ', 'チュウ', '座り', 'ヒキ'];
  let sheet;
  let data = { sets: [], give: 0, want: 0 };
  let tab = 'give';
  let query = '';

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const poseRank = pose => { const i = POSE_ORDER.indexOf(pose); return i < 0 ? POSE_ORDER.length : i; };

  function build(holdings, wishes) {
    const sets = new Map();
    const slot = (row) => {
      const key = row.member_name + '\u0000' + row.kind_name;
      if (!sets.has(key)) sets.set(key, { member: row.member_name, kind: row.kind_name, poses: new Map() });
      const poses = sets.get(key).poses;
      if (!poses.has(row.pose)) poses.set(row.pose, { have: 0, want: 0 });
      return poses.get(row.pose);
    };
    for (const row of holdings) slot(row).have += Number(row.quantity) || 0;
    for (const row of wishes) slot(row).want += Number(row.quantity) || 0;
    let give = 0, want = 0;
    const list = [...sets.values()].map(set => {
      const poses = [...set.poses].map(([pose, v]) => ({ pose, have: v.have, want: v.want, spare: Math.max(0, v.have - 1) }))
        .sort((a, b) => poseRank(a.pose) - poseRank(b.pose) || a.pose.localeCompare(b.pose, 'ja'));
      for (const p of poses) { if (p.spare) give++; if (p.want && !p.have) want++; }
      return { ...set, poses, text: norm(set.member + set.kind + poses.map(p => p.pose).join('')) };
    });
    data = { sets: list, give, want };
  }

  function visiblePoses(set) {
    if (tab === 'give') return set.poses.filter(p => p.spare > 0);
    if (tab === 'want') return set.poses.filter(p => p.want > 0 && !p.have);
    return set.poses.filter(p => p.have > 0 || p.want > 0);
  }

  function chip(p) {
    const node = el('span', 'venue-chip');
    node.append(el('span', 'venue-chip-pose', p.pose));
    if (tab === 'give') { node.classList.add('is-give'); node.append(el('b', '', '×' + p.spare)); }
    else if (tab === 'want') { node.classList.add('is-want'); node.append(el('b', '', p.want > 1 ? '×' + p.want : '求')); }
    else if (p.have) { node.classList.add(p.spare ? 'is-give' : 'is-own'); node.append(el('b', '', p.have > 1 ? '×' + p.have : '所持')); }
    else { node.classList.add('is-want'); node.append(el('b', '', '求')); }
    return node;
  }

  function render() {
    const tokens = query.normalize('NFKC').toLowerCase().split(/[\s、,]+/).filter(Boolean);
    const list = sheet.querySelector('.venue-list');
    list.replaceChildren();
    let shown = 0;
    for (const set of data.sets) {
      if (tokens.length && !tokens.every(t => set.text.includes(norm(t)))) continue;
      const poses = visiblePoses(set);
      if (!poses.length) continue;
      shown++;
      const card = el('article', 'venue-card');
      const head = el('div', 'venue-card-head');
      head.append(el('strong', '', set.member), el('span', '', set.kind));
      const row = el('div', 'venue-chips');
      row.append(...poses.map(chip));
      card.append(head, row);
      list.append(card);
    }
    if (!shown) {
      const empty = el('div', 'venue-empty');
      if (tokens.length) {
        empty.append(el('strong', '', '手元の記録にはありません'), el('p', '', '「' + query.trim() + '」は、所持にも欲しい写真にも登録がありません（この端末の記録のみで判定）。'));
      } else {
        empty.append(el('strong', '', tab === 'give' ? '譲れる写真はまだありません' : tab === 'want' ? '探している写真はまだありません' : '記録がありません'),
          el('p', '', tab === 'give' ? '2枚以上持っているポーズが、ここに並びます。' : '欲しい写真から追加すると、ここに並びます。'));
      }
      list.append(empty);
    }
    sheet.querySelectorAll('.venue-tab').forEach(btn => {
      const on = btn.dataset.tab === tab;
      btn.setAttribute('aria-selected', String(on));
      if (btn.dataset.tab === 'give') btn.querySelector('b').textContent = data.give;
      if (btn.dataset.tab === 'want') btn.querySelector('b').textContent = data.want;
    });
  }

  /* 投稿文: trade-import の「【譲】/【求】＋衣装名＋メンバー ポーズ」形式にそろえる */
  function postText(side) {
    const kinds = new Map();
    for (const set of data.sets) {
      const poses = set.poses.filter(p => side === 'give' ? p.spare > 0 : p.want > 0 && !p.have)
        .map(p => p.pose + ((side === 'give' ? p.spare : p.want) > 1 ? (side === 'give' ? p.spare : p.want) : ''));
      if (!poses.length) continue;
      if (!kinds.has(set.kind)) kinds.set(set.kind, []);
      kinds.get(set.kind).push(set.member + ' ' + poses.join('・'));
    }
    if (!kinds.size) return '';
    return [side === 'give' ? '【譲】' : '【求】', ...[...kinds].flatMap(([kind, lines]) => [kind, ...lines])].join('\n');
  }
  async function copyPost(side) {
    const text = postText(side);
    if (!text) { toast(side === 'give' ? '譲れる写真がありません' : '探している写真がありません', 'error'); return; }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = el('textarea');
      area.value = text; area.style.cssText = 'position:fixed;opacity:0';
      sheet.append(area); area.select();
      const ok = document.execCommand?.('copy');
      area.remove();
      if (!ok) { toast('コピーできませんでした', 'error'); return; }
    }
    toast((side === 'give' ? '譲' : '求') + 'の投稿文をコピーしました', 'success');
  }

  function create() {
    sheet = el('dialog', 'venue-sheet');
    sheet.setAttribute('aria-labelledby', 'venue-title');
    sheet.innerHTML = `
      <header class="venue-head">
        <div><h2 id="venue-title">会場モード</h2><p class="venue-status" role="status"></p></div>
        <button class="dialog-close-x venue-close" type="button" aria-label="閉じる"><i data-lucide="x"></i></button>
      </header>
      <div class="venue-search"><i data-lucide="search" aria-hidden="true"></i>
        <input type="search" placeholder="メンバー・衣装・ポーズで探す" autocomplete="off" enterkeyhint="search" aria-label="手元の記録を検索"></div>
      <div class="venue-tabs" role="tablist">
        <button class="venue-tab" role="tab" data-tab="give" type="button">譲れる <b>0</b></button>
        <button class="venue-tab" role="tab" data-tab="want" type="button">探している <b>0</b></button>
        <button class="venue-tab" role="tab" data-tab="all" type="button">すべて</button>
      </div>
      <div class="venue-list" aria-live="polite"></div>
      <footer class="venue-foot">
        <button class="btn" data-copy="give" type="button">譲を投稿文でコピー</button>
        <button class="btn" data-copy="want" type="button">求を投稿文でコピー</button>
      </footer>`;
    document.body.append(sheet);
    window.lucide?.createIcons?.();
    sheet.querySelector('.venue-close').addEventListener('click', () => sheet.close());
    sheet.addEventListener('click', e => { if (e.target === sheet) sheet.close(); });
    sheet.querySelector('input').addEventListener('input', e => { query = e.target.value; render(); });
    sheet.querySelector('.venue-tabs').addEventListener('click', e => {
      const btn = e.target.closest('.venue-tab');
      if (btn) { tab = btn.dataset.tab; render(); }
    });
    sheet.querySelector('.venue-foot').addEventListener('click', e => {
      const btn = e.target.closest('[data-copy]');
      if (btn) copyPost(btn.dataset.copy);
    });
    sheet.addEventListener('close', () => document.body.style.removeProperty('overflow'));
  }

  function status(text, offline) {
    const node = sheet.querySelector('.venue-status');
    node.textContent = text;
    node.classList.toggle('is-offline', Boolean(offline));
  }
  const stamp = ms => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);

  window.openVenueMode = async function openVenueMode() {
    if (!sheet) create();
    if (!sheet.open) { sheet.showModal(); document.body.style.overflow = 'hidden'; }
    const [h, w] = await Promise.all([readOfflinePhotoList('holdings'), readOfflinePhotoList('wishlist')]);
    if (h) {
      build(h.data, w?.data || []);
      render();
      status('端末の保存データ（' + stamp(h.saved) + '）', true);
    } else {
      status('読み込み中…');
      sheet.querySelector('.venue-list').replaceChildren(el('div', 'venue-empty', '読み込み中…'));
    }
    if (navigator.onLine === false || await refreshOutboxCount()) {
      if (!h) {
        build([], []); render();
        status('オフライン', true);
        sheet.querySelector('.venue-list .venue-empty strong').textContent = 'この端末に保存されていません';
        sheet.querySelector('.venue-list .venue-empty p').textContent = '会場で使うには、通信できる場所で「設定 › 所持・欲しい写真を端末に保存」をオンにしてください。';
      }
      return; // 未同期の編集がある間は、端末の内容が最新
    }
    try {
      const [owned, wanted] = await Promise.all([api('api/holdings.php?action=list'), api('api/wishlist.php')]);
      await Promise.all([cachePhotoList('holdings', owned.holdings), cachePhotoList('wishlist', wanted.items)]);
      build(owned.holdings, wanted.items);
      if (sheet.open) { render(); status('最新の状態'); }
    } catch (error) {
      if (!h) {
        status('通信できません', true);
        sheet.querySelector('.venue-list').replaceChildren(el('div', 'venue-empty', friendlyError(error)));
      }
    }
  };
})();
