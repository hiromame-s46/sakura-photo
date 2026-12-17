<?php
declare(strict_types=1);

/**
 * 交換予定（事前に「誰と・どこで・何を」交換するか登録する機能）。
 * status='planned' の予定の譲は「確定」として扱い、自分の募集の譲リストから
 * 残り枚数を差し引いて表示する。予定を取り消すと確定は解放され、
 * 予定が完了（QR 交換の成立・手動完了）すると募集側は実際に減らした分だけ減る。
 *
 * 共有の交換予定（thread_id がある予定）: メッセージの相手とふたりで持つ1件の予定。
 * 行は作った人（user_id）の向きで持ち、相手（partner_user_id）には譲・求を入れ替えて見せる。
 * どちらも編集でき、編集のたびに revision が進む（古い内容への上書きは plan_changed で断る）。
 * 会話の予定は「提案」として始まり、ふたりともいまの内容に合意すると交換予定として確定する。
 * その後の受け渡しは、郵送なら発送・到着の記録ごとに自分の分だけ所持へ反映し（*_applied_at）、
 * 手渡しなら、ふたりがそれぞれ「受け渡し完了」を押すと残りを反映して1つの交換として確定する
 * （trade-shared-plans.php）。
 */

function ensure_trade_plans_table(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    $pdo->exec("CREATE TABLE IF NOT EXISTS trade_plans (
        id CHAR(32) NOT NULL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        partner_user_id BIGINT,
        partner_name VARCHAR(80) NOT NULL,
        partner_contact VARCHAR(15) NOT NULL DEFAULT '',
        meet_date CHAR(10),
        meet_time CHAR(5),
        place VARCHAR(120) NOT NULL DEFAULT '',
        note VARCHAR(220) NOT NULL DEFAULT '',
        give TEXT NOT NULL,
        want TEXT NOT NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'planned',
        exchange_token CHAR(32),
        shipped_at BIGINT,
        received_at BIGINT,
        tracking VARCHAR(40) NOT NULL DEFAULT '',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
    )");
    // 郵送の進み具合（発送・到着・追跡番号）。先行版のテーブルには無いので足す（既にあれば失敗するだけ）
    foreach (['shipped_at BIGINT', 'received_at BIGINT', "tracking VARCHAR(40) NOT NULL DEFAULT ''", 'share_images INTEGER NOT NULL DEFAULT 1',
        // 共有の交換予定（相手側の設定・進み具合・確認と、どちらが消したか）
        'thread_id BIGINT', 'revision INTEGER NOT NULL DEFAULT 1', 'edited_by BIGINT',
        'owner_confirmed INTEGER', 'peer_confirmed INTEGER', 'peer_share_images INTEGER NOT NULL DEFAULT 1',
        // 受け渡し完了（手渡し）の確認と、発送・到着ごとに反映済みの面（作った人向きの give/want）
        'owner_handover INTEGER', 'peer_handover INTEGER',
        'owner_give_applied_at BIGINT', 'peer_give_applied_at BIGINT',
        'owner_want_applied_at BIGINT', 'peer_want_applied_at BIGINT',
        'peer_shipped_at BIGINT', 'peer_received_at BIGINT', "peer_tracking VARCHAR(40) NOT NULL DEFAULT ''",
        'owner_hidden INTEGER NOT NULL DEFAULT 0', 'peer_hidden INTEGER NOT NULL DEFAULT 0'] as $column) {
        try { $pdo->exec('ALTER TABLE trade_plans ADD COLUMN ' . $column); } catch (Throwable $e) { /* 既にある */ }
    }
}

function plan_is_shared(array $row): bool {
    return ($row['thread_id'] ?? null) !== null && ($row['partner_user_id'] ?? null) !== null;
}

/** 共有の予定で、相手側から見たときの「相手」（作った人）の表示名。会話での呼び名を使う */
function plan_owner_alias(PDO $pdo, array $row): string {
    $stmt = $pdo->prepare('SELECT owner_id, guest_id, owner_alias, guest_alias FROM trade_threads WHERE id = ?');
    $stmt->execute([(int)$row['thread_id']]);
    $thread = $stmt->fetch();
    if (!$thread) return '交換相手';
    require_once __DIR__ . '/trade-threads.php';
    $alias = thread_peer_alias($thread, (int)$thread['owner_id'] !== (int)$row['user_id']);
    return preg_replace('/さん$/u', '', (string)$alias) ?: '交換相手';
}

/** $viewer から見た予定。共有の予定を相手が見るときは、譲・求と相手側の設定に入れ替える */
function trade_plan_public(array $row, ?int $viewer = null, ?PDO $pdo = null): array {
    $shared = plan_is_shared($row);
    $owner = $viewer === null || (int)$row['user_id'] === $viewer;
    $give = json_decode($row['give'], true, 512, JSON_THROW_ON_ERROR);
    $want = json_decode($row['want'], true, 512, JSON_THROW_ON_ERROR);
    $revision = (int)($row['revision'] ?? 1);
    $mineConfirmed = (int)($row[$owner ? 'owner_confirmed' : 'peer_confirmed'] ?? 0) === $revision;
    $peerConfirmed = (int)($row[$owner ? 'peer_confirmed' : 'owner_confirmed'] ?? 0) === $revision;
    $side = fn(string $column) => $row[$owner ? $column : 'peer_' . $column] ?? null;
    return [
        'id' => $row['id'],
        'partner_name' => $owner ? $row['partner_name'] : ($pdo ? plan_owner_alias($pdo, $row) : '交換相手'),
        'partner_contact' => $owner ? $row['partner_contact'] : '',
        'partner_user_id' => $owner ? ($row['partner_user_id'] === null ? null : (int)$row['partner_user_id']) : (int)$row['user_id'],
        'date' => $row['meet_date'] ?? '',
        'time' => $row['meet_time'] ?? '',
        'place' => $row['place'],
        'note' => $row['note'],
        'give' => $owner ? $give : $want,
        'want' => $owner ? $want : $give,
        'status' => $row['status'],
        'exchange_token' => $row['exchange_token'],
        'shipped_at' => $side('shipped_at') !== null ? (int)$side('shipped_at') : null,
        'received_at' => $side('received_at') !== null ? (int)$side('received_at') : null,
        'tracking' => (string)($side('tracking') ?? ''),
        'share_images' => (int)($side('share_images') ?? 1) === 1,
        'shared' => $shared,
        'mine' => $owner,
        'thread_id' => $shared ? (int)$row['thread_id'] : null,
        'revision' => $revision,
        'edited_by_me' => $shared && $viewer !== null && (int)($row['edited_by'] ?? $row['user_id']) === $viewer,
        'confirmed' => ['me' => $shared && $mineConfirmed, 'peer' => $shared && $peerConfirmed],
        // 提案への合意（ふたりともいまの内容を確認済みか）と、受け渡し完了の確認
        'agreed' => $shared && $mineConfirmed && $peerConfirmed,
        'handover' => [
            'me' => $shared && (int)($row[$owner ? 'owner_handover' : 'peer_handover'] ?? 0) === $revision,
            'peer' => $shared && (int)($row[$owner ? 'peer_handover' : 'owner_handover'] ?? 0) === $revision,
        ],
        // 自分の渡す分・受け取る分が、発送・到着の記録で所持へ反映済みか
        'applied' => [
            'give' => ($row[$owner ? 'owner_give_applied_at' : 'peer_give_applied_at'] ?? null) !== null,
            'want' => ($row[$owner ? 'owner_want_applied_at' : 'peer_want_applied_at'] ?? null) !== null,
        ],
        'created_at' => (int)$row['created_at'],
        'updated_at' => (int)$row['updated_at'],
    ];
}

/** 自分が参加している予定（自分が作った予定か、相手として加わっている共有の予定）。[行, 自分が作った人か] */
function plan_for_user(PDO $pdo, string $id, int $uid, bool $lock = false): array {
    ensure_trade_plans_table($pdo);
    $sql = 'SELECT * FROM trade_plans WHERE id = ? AND (user_id = ? OR (thread_id IS NOT NULL AND partner_user_id = ?))';
    if ($lock && $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$id, $uid, $uid]);
    $row = $stmt->fetch();
    if (!$row) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_out(['error' => 'plan_unavailable'], 404);
    }
    return [$row, (int)$row['user_id'] === $uid];
}

/** planned な交換予定の譲を catalog_id => 枚数 で集計する（確定数）。 */
function plan_commitments(PDO $pdo, int $uid, string $exceptPlanId = ''): array {
    ensure_trade_plans_table($pdo);
    // 共有の予定に相手として加わっているときは、その予定の「求」が自分の渡す分。
    // 発送の記録で所持から外した分は予約から外す（既に手元に無いため）
    $stmt = $pdo->prepare('SELECT user_id, give, want, owner_give_applied_at, peer_give_applied_at FROM trade_plans
        WHERE status = \'planned\' AND id <> ? AND (user_id = ? OR (thread_id IS NOT NULL AND partner_user_id = ?))');
    $stmt->execute([$exceptPlanId, $uid, $uid]);
    $committed = [];
    foreach ($stmt->fetchAll() as $planRow) {
        $mine = (int)$planRow['user_id'] === $uid;
        if ($planRow[$mine ? 'owner_give_applied_at' : 'peer_give_applied_at'] !== null) continue;
        $raw = $mine ? $planRow['give'] : $planRow['want'];
        foreach (json_decode($raw, true, 512, JSON_THROW_ON_ERROR) as $card) {
            $id = (int)$card['catalog_id'];
            $committed[$id] = ($committed[$id] ?? 0) + (int)$card['quantity'];
        }
    }
    return $committed;
}

/** 複数ユーザー分をまとめて取得する（募集一覧の残り表示用）。user_id => [catalog_id => 枚数] */
function plans_commitments_map(PDO $pdo, array $uids): array {
    $uids = array_values(array_unique(array_map('intval', $uids)));
    if (!$uids) return [];
    ensure_trade_plans_table($pdo);
    $placeholders = implode(', ', array_fill(0, count($uids), '?'));
    $stmt = $pdo->prepare("SELECT user_id, partner_user_id, thread_id, give, want, owner_give_applied_at, peer_give_applied_at FROM trade_plans WHERE status = 'planned'
        AND (user_id IN ($placeholders) OR (thread_id IS NOT NULL AND partner_user_id IN ($placeholders)))");
    $stmt->execute([...$uids, ...$uids]);
    $map = [];
    $wanted = array_flip($uids);
    foreach ($stmt->fetchAll() as $row) {
        $sides = [[(int)$row['user_id'], 'give', 'owner_give_applied_at']];
        if ($row['thread_id'] !== null && $row['partner_user_id'] !== null) $sides[] = [(int)$row['partner_user_id'], 'want', 'peer_give_applied_at'];
        foreach ($sides as [$uid, $column, $appliedColumn]) {
            if ($row[$appliedColumn] !== null) continue; // 発送済みの分は予約しない
            if (!isset($wanted[$uid])) continue;
            foreach (json_decode($row[$column], true, 512, JSON_THROW_ON_ERROR) as $card) {
                $id = (int)$card['catalog_id'];
                $map[$uid][$id] = ($map[$uid][$id] ?? 0) + (int)$card['quantity'];
            }
        }
    }
    return $map;
}

/**
 * 交換の成立分だけ自分の募集を減らす（settle と同じ扱い）。
 * 募集に無い写真は触らない。譲・求の両方が空になったら募集ごと終了し、
 * 残った譲から外れた写真の掲載画像は破棄キューへ回す。
 * 呼び出し側のトランザクションの中で呼ぶこと。
 */
function decrement_listing(PDO $pdo, int $uid, array $giveSel, array $wantSel): void {
    $sql = 'SELECT token, payload FROM trade_listings WHERE user_id = ?';
    if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$uid]);
    $row = $stmt->fetch();
    if (!$row) return;
    $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    foreach (['give' => $giveSel, 'want' => $wantSel] as $side => $selection) {
        if (!$selection) continue;
        $spent = array_column($selection, 'quantity', 'catalog_id');
        foreach ($payload[$side] as &$card) {
            $id = (int)$card['catalog_id'];
            if (isset($spent[$id])) {
                $card['quantity'] = max(0, (int)$card['quantity'] - (int)$spent[$id]);
            }
        }
        unset($card);
        $payload[$side] = array_values(array_filter($payload[$side], fn($card) => (int)$card['quantity'] > 0));
    }
    $token = $row['token'];
    if (!$payload['give'] && !$payload['want']) {
        $pdo->prepare('DELETE FROM trade_listing_images WHERE listing_token = ?')->execute([$token]);
        $pdo->prepare('DELETE FROM trade_listings WHERE user_id = ?')->execute([$uid]);
        return;
    }
    $pdo->prepare('UPDATE trade_listings SET payload = ?, revision = revision + 1, updated_at = ? WHERE user_id = ?')
        ->execute([json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), time(), $uid]);
    $remainingIds = array_column($payload['give'], 'catalog_id');
    $prune = 'DELETE FROM trade_listing_images WHERE listing_token = ?';
    if ($remainingIds) $prune .= ' AND catalog_id NOT IN (' . implode(', ', array_fill(0, count($remainingIds), '?')) . ')';
    $pdo->prepare($prune)->execute([$token, ...$remainingIds]);
}

/**
 * 予定の1面を所持と募集へ反映する（発送・到着の記録ごと）。
 * give 側は所持から取り除き、want 側は所持に足す。募集はその分だけ減らす。
 * 呼び出し側のトランザクションの中で呼ぶこと（反映済みの欄は呼び出し側で確かめる）。
 */
function apply_plan_give(PDO $pdo, int $uid, array $cards): void {
    if (!$cards) return;
    remove_trade_holdings($pdo, $uid, $cards);
    decrement_listing($pdo, $uid, $cards, []);
}

function apply_plan_want(PDO $pdo, int $uid, array $cards): void {
    if (!$cards) return;
    apply_collection_items($pdo, $uid, $cards);
    decrement_listing($pdo, $uid, [], $cards);
}

/** 予定の譲・求（作った人の向きの行から出す） */
function plan_cards(array $row): array {
    return [json_decode($row['give'], true, 512, JSON_THROW_ON_ERROR),
        json_decode($row['want'], true, 512, JSON_THROW_ON_ERROR)];
}

/** どれかの面が反映済みか（反映後は内容の編集・取り消しができない） */
function plan_any_applied(array $row): bool {
    foreach (['owner_give_applied_at', 'peer_give_applied_at', 'owner_want_applied_at', 'peer_want_applied_at'] as $column) {
        if (($row[$column] ?? null) !== null) return true;
    }
    return false;
}

/**
 * 渡す・受け取る両方の面が反映済みか（空の面は満たされたことにする）。
 * 共有の予定では、作った人の譲は相手の受け取りと組になる。
 */
function plan_all_applied(array $row): bool {
    [$give, $want] = plan_cards($row);
    $applied = fn(string $column) => ($row[$column] ?? null) !== null;
    if (plan_is_shared($row)) {
        $giveDone = !$give || ($applied('owner_give_applied_at') && $applied('peer_want_applied_at'));
        $wantDone = !$want || ($applied('peer_give_applied_at') && $applied('owner_want_applied_at'));
    } else {
        $giveDone = !$give || $applied('owner_give_applied_at');
        $wantDone = !$want || $applied('owner_want_applied_at');
    }
    return $giveDone && $wantDone;
}

function get_trade_plans(PDO $pdo, int $uid): never {
    ensure_trade_plans_table($pdo);
    $stmt = $pdo->prepare("SELECT * FROM trade_plans
        WHERE (user_id = ? AND owner_hidden = 0) OR (thread_id IS NOT NULL AND partner_user_id = ? AND peer_hidden = 0)
        ORDER BY CASE status WHEN 'planned' THEN 0 WHEN 'done' THEN 1 ELSE 2 END,
        COALESCE(meet_date, '9999-99-99'), meet_time, created_at DESC LIMIT 100");
    $stmt->execute([$uid, $uid]);
    json_out(['plans' => array_map(fn($row) => trade_plan_public($row, $uid, $pdo), $stmt->fetchAll())]);
}

function plan_id(array $body): string {
    $id = $body['id'] ?? '';
    if (!is_string($id) || !preg_match('/^[a-f0-9]{32}$/D', $id)) json_out(['error' => 'invalid_trade'], 400);
    return $id;
}

function save_trade_plan(PDO $pdo, int $uid, array $body): never {
    ensure_trade_plans_table($pdo);
    $id = $body['id'] ?? '';
    if ($id !== '' && (!is_string($id) || !preg_match('/^[a-f0-9]{32}$/D', $id))) {
        json_out(['error' => 'invalid_trade'], 400);
    }
    $partnerName = trade_text($body, 'partner_name', 80);
    $contact = ltrim(trade_text($body, 'partner_contact', 16), '@');
    $place = trade_text($body, 'place', 120);
    $note = trade_text($body, 'note', 220);
    $date = trade_text($body, 'date', 10);
    $time = trade_text($body, 'time', 5);
    if ($partnerName === '' || ($contact !== '' && !preg_match('/^[a-zA-Z0-9_]{1,15}$/D', $contact))) {
        json_out(['error' => 'invalid_trade'], 400);
    }
    if ($date !== '') {
        $parsed = DateTimeImmutable::createFromFormat('!Y-m-d', $date);
        if (!$parsed || $parsed->format('Y-m-d') !== $date) json_out(['error' => 'invalid_trade'], 400);
    }
    if ($time !== '' && !preg_match('/^([01]\d|2[0-3]):[0-5]\d$/D', $time)) {
        json_out(['error' => 'invalid_trade'], 400);
    }
    $partnerUserId = filter_var($body['partner_user_id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    // 共有の予定: 既存なら参加者か確かめ、新しく作るなら会話の相手を予定の相手にする
    $existing = null;
    $isOwner = true;
    $threadId = null;
    if ($id !== '') {
        [$existing, $isOwner] = plan_for_user($pdo, $id, $uid);
        if (!plan_is_shared($existing) && !$isOwner) json_out(['error' => 'plan_unavailable'], 404);
        // 発送・到着で所持へ反映済みの分がある予定は、内容を変えられない（記録を取り消してから）
        if (plan_any_applied($existing)) json_out(['error' => 'plan_already_applied'], 409);
    } elseif (isset($body['thread'])) {
        require_once __DIR__ . '/trade-threads.php';
        [$thread, $peer] = thread_access($pdo, $uid, $body['thread']);
        if ($thread['blocked_by'] !== null) json_out(['error' => 'thread_blocked'], 403);
        $threadId = (int)$thread['id'];
        $partnerUserId = $peer;
    }
    if ($existing && plan_is_shared($existing)) {
        $revision = filter_var($body['revision'] ?? null, FILTER_VALIDATE_INT);
        if ($revision !== (int)$existing['revision']) json_out(['error' => 'plan_changed'], 409);
        if (!$isOwner) {
            // 相手側は、相手の名前・連絡先を変えない（作った人の手元の呼び名なので）
            $partnerName = $existing['partner_name'];
            $contact = $existing['partner_contact'];
        }
        $partnerUserId = (int)$existing['partner_user_id'];
    }
    $give = trade_items($pdo, $body['give'] ?? []);
    $want = trade_items($pdo, $body['want'] ?? []);
    if (!$give && !$want) json_out(['error' => 'trade_items_required'], 400);
    if (array_intersect(array_column($give, 'catalog_id'), array_column($want, 'catalog_id'))) {
        json_out(['error' => 'trade_overlap'], 400);
    }
    if ($give) {
        $stock = $pdo->prepare('SELECT catalog_id, SUM(quantity) AS total FROM holdings WHERE user_id = ? GROUP BY catalog_id');
        $stock->execute([$uid]);
        $quantities = array_column($stock->fetchAll(), 'total', 'catalog_id');
        // 他の「予定」で確定済みの枚数は予約済み。残りを超える二重の予定は作らせない
        $reserved = plan_commitments($pdo, $uid, $id);
        foreach ($give as $card) {
            $total = (int)($quantities[$card['catalog_id']] ?? 0);
            if ($total < $card['quantity']) json_out(['error' => 'trade_stock'], 400);
            if ($total - (int)($reserved[(int)$card['catalog_id']] ?? 0) < $card['quantity']) {
                json_out(['error' => 'trade_reserved'], 409);
            }
        }
    }
    $now = time();
    $shareImages = ($body['share_images'] ?? true) !== false ? 1 : 0;
    // 行は作った人の向きで持つ（相手側の編集は入れ替えて保存する）
    [$ownerGive, $ownerWant] = $isOwner ? [$give, $want] : [$want, $give];
    $giveJson = json_encode($ownerGive, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    $wantJson = json_encode($ownerWant, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    if ($existing && plan_is_shared($existing)) {
        // 内容が変わったら、ふたりの「受け渡し完了」は取り消す（新しい内容で確かめ直す）
        $stmt = $pdo->prepare('UPDATE trade_plans SET partner_name = ?, partner_contact = ?, meet_date = ?, meet_time = ?, place = ?, note = ?,
            give = ?, want = ?, ' . ($isOwner ? 'share_images' : 'peer_share_images') . ' = ?, revision = revision + 1, edited_by = ?,
            owner_confirmed = NULL, peer_confirmed = NULL, owner_handover = NULL, peer_handover = NULL, updated_at = ?
            WHERE id = ? AND revision = ? AND status = \'planned\'');
        $stmt->execute([$partnerName, $contact, $date === '' ? null : $date, $time === '' ? null : $time, $place, $note,
            $giveJson, $wantJson, $shareImages, $uid, $now, $id, (int)$existing['revision']]);
        if (!$stmt->rowCount()) json_out(['error' => 'plan_changed'], 409);
        require_once __DIR__ . '/trade-shared-plans.php';
        sync_shared_plan_exchange($pdo, $id);
        $row = plan_for_user($pdo, $id, $uid)[0];
        json_out(['ok' => true, 'id' => $id, 'plan' => trade_plan_public($row, $uid, $pdo)]);
    }
    if ($id === '') {
        $id = bin2hex(random_bytes(16));
        $pdo->prepare('INSERT INTO trade_plans (id, user_id, partner_user_id, partner_name, partner_contact,
            meet_date, meet_time, place, note, give, want, status, share_images, thread_id, edited_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'planned\', ?, ?, ?, ?, ?)')
            ->execute([$id, $uid, $partnerUserId ?: null, $partnerName, $contact,
                $date === '' ? null : $date, $time === '' ? null : $time, $place, $note, $giveJson, $wantJson, $shareImages, $threadId, $uid, $now, $now]);
    } else {
        $stmt = $pdo->prepare('UPDATE trade_plans SET partner_user_id = ?, partner_name = ?, partner_contact = ?,
            meet_date = ?, meet_time = ?, place = ?, note = ?, give = ?, want = ?, share_images = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND status = \'planned\'');
        $stmt->execute([$partnerUserId ?: null, $partnerName, $contact,
            $date === '' ? null : $date, $time === '' ? null : $time, $place, $note, $giveJson, $wantJson, $shareImages, $now, $id, $uid]);
        if (!$stmt->rowCount()) json_out(['error' => 'plan_unavailable'], 404);
    }
    $row = plan_for_user($pdo, $id, $uid)[0];
    json_out(['ok' => true, 'id' => $id, 'plan' => trade_plan_public($row, $uid, $pdo)]);
}

function cancel_trade_plan(PDO $pdo, int $uid, array $body): never {
    ensure_trade_plans_table($pdo);
    // 共有の予定は、どちらが取り消してもふたりの予定が取り消しになる
    $id = plan_id($body);
    [$existing] = plan_for_user($pdo, $id, $uid);
    if (plan_any_applied($existing)) json_out(['error' => 'plan_already_applied'], 409);
    $stmt = $pdo->prepare("UPDATE trade_plans SET status = 'cancelled', edited_by = ?, updated_at = ? WHERE id = ? AND status = 'planned'");
    $stmt->execute([$uid, time(), $id]);
    if (!$stmt->rowCount()) json_out(['error' => 'plan_unavailable'], 404);
    json_out(['ok' => true]);
}

/**
 * 郵送の進み具合を記録し、確定した予定では自分の分だけ所持と募集へ反映する。
 * step: shipped（自分が発送＝自分の譲を取り除く）/ received（相手から到着＝自分の求を足す）、
 * on=false で取り消す（反映も戻す。募集の枚数は戻さないので、必要なら募集を編集する）。
 * 共有の予定は提案に合意（ふたりとも）してから反映する。合意前に記録した分は、合意したときに反映される。
 */
function progress_trade_plan(PDO $pdo, int $uid, array $body): never {
    require_once __DIR__ . '/trade-settlement.php'; // 所持の反映（remove_trade_holdings）用
    ensure_trade_plans_table($pdo);
    $id = plan_id($body);
    $step = $body['step'] ?? '';
    if (!in_array($step, ['shipped', 'received'], true)) json_out(['error' => 'invalid_trade'], 400);
    $on = ($body['on'] ?? true) !== false;
    $tracking = trade_text($body, 'tracking', 40);
    if ($tracking !== '' && !preg_match('/^[0-9A-Za-z\- ]{4,40}$/D', $tracking)) json_out(['error' => 'invalid_tracking'], 400);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    [$plan, $isOwner] = plan_for_user($pdo, $id, $uid, true);
    if ($plan['status'] !== 'planned') {
        $pdo->rollBack();
        json_out(['error' => 'plan_unavailable'], 404);
    }
    $shared = plan_is_shared($plan);
    $revision = (int)($plan['revision'] ?? 1);
    $agreed = !$shared
        || ((int)($plan['owner_confirmed'] ?? 0) === $revision && (int)($plan['peer_confirmed'] ?? 0) === $revision);
    // この人の発送・到着の欄。共有の相手側は peer_ の欄に記録する
    $dateColumn = ($isOwner ? '' : 'peer_') . ($step === 'shipped' ? 'shipped_at' : 'received_at');
    $appliedColumn = ($isOwner ? 'owner' : 'peer') . '_' . ($step === 'shipped' ? 'give' : 'want') . '_applied_at';
    [$rowGive, $rowWant] = plan_cards($plan);
    $myCards = $step === 'shipped' ? ($isOwner ? $rowGive : $rowWant) : ($isOwner ? $rowWant : $rowGive);
    $wasOn = $plan[$dateColumn] !== null;
    $wasApplied = $plan[$appliedColumn] !== null;
    $now = time();
    $applied = false;
    if ($on && !$wasOn) {
        $sets = "$dateColumn = ?, updated_at = ?";
        $params = [$now, $now];
        if ($step === 'shipped') { $sets .= ", " . ($isOwner ? '' : 'peer_') . "tracking = ?"; $params[] = $tracking; }
        if ($agreed && !$wasApplied && $myCards) {
            if ($step === 'shipped') apply_plan_give($pdo, $uid, $myCards); else apply_plan_want($pdo, $uid, $myCards);
            $sets .= ", $appliedColumn = ?";
            $params[] = $now;
            $applied = true;
        }
        $params[] = $id;
        $pdo->prepare("UPDATE trade_plans SET $sets WHERE id = ?")->execute($params);
    } elseif (!$on && $wasOn) {
        $sets = "$dateColumn = NULL, updated_at = ?";
        $params = [$now];
        if ($step === 'shipped') { $sets .= ", " . ($isOwner ? '' : 'peer_') . "tracking = ''"; }
        if ($wasApplied && $myCards) {
            // 記録を取り消したら、所持も戻す（募集の枚数は戻せないためそのまま）
            if ($step === 'shipped') apply_collection_items($pdo, $uid, $myCards); else remove_trade_holdings($pdo, $uid, $myCards);
            $sets .= ", $appliedColumn = NULL";
            $applied = true;
        }
        $params[] = $id;
        $pdo->prepare("UPDATE trade_plans SET $sets WHERE id = ?")->execute($params);
    } elseif ($on && $step === 'shipped' && $tracking !== '') {
        $prefix = $isOwner ? '' : 'peer_';
        $pdo->prepare("UPDATE trade_plans SET {$prefix}tracking = ?, updated_at = ? WHERE id = ?")
            ->execute([$tracking, $now, $id]);
    }
    $row = plan_for_user($pdo, $id, $uid, true)[0];
    $done = false;
    if (plan_all_applied($row)) {
        if ($shared) {
            require_once __DIR__ . '/trade-shared-plans.php';
            finalize_shared_plan($pdo, $row);
        } else {
            $pdo->prepare("UPDATE trade_plans SET status = 'done', updated_at = ? WHERE id = ?")->execute([$now, $id]);
        }
        $done = true;
        $row = plan_for_user($pdo, $id, $uid)[0];
    }
    $pdo->commit();
    json_out(['ok' => true, 'applied' => $applied, 'done' => $done,
        'plan' => trade_plan_public($row, $uid, $pdo)]);
}

function delete_trade_plan(PDO $pdo, int $uid, array $body): never {
    ensure_trade_plans_table($pdo);
    $id = plan_id($body);
    [$row, $isOwner] = plan_for_user($pdo, $id, $uid);
    if (plan_is_shared($row)) {
        // 共有の予定は自分の一覧から外すだけ（予定中は相手のものでもあるので、先に取り消してもらう）
        if ($row['status'] === 'planned') json_out(['error' => 'plan_shared_active'], 409);
        $pdo->prepare('UPDATE trade_plans SET ' . ($isOwner ? 'owner_hidden' : 'peer_hidden') . ' = 1 WHERE id = ?')->execute([$id]);
        $pdo->prepare('DELETE FROM trade_plans WHERE id = ? AND owner_hidden = 1 AND peer_hidden = 1')->execute([$id]);
        json_out(['ok' => true]);
    }
    $stmt = $pdo->prepare('DELETE FROM trade_plans WHERE id = ? AND user_id = ?');
    $stmt->execute([$id, $uid]);
    if (!$stmt->rowCount()) json_out(['error' => 'plan_unavailable'], 404);
    json_out(['ok' => true]);
}

/** QR を使わずに渡し終えた予定の手動完了。所持と募集へ settle と同じ反映をする。 */
function complete_trade_plan(PDO $pdo, int $uid, array $body): never {
    ensure_trade_plans_table($pdo);
    $id = plan_id($body);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $sql = 'SELECT * FROM trade_plans WHERE id = ? AND user_id = ?';
    if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$id, $uid]);
    $plan = $stmt->fetch();
    if (!$plan || $plan['status'] !== 'planned') {
        $pdo->rollBack();
        json_out(['error' => 'plan_unavailable'], 404);
    }
    if (plan_is_shared($plan)) {
        // 共有の予定は合意と受け渡し完了（または発送・到着の記録）で確定する（片方だけで所持を動かさない）
        $pdo->rollBack();
        json_out(['error' => 'plan_shared_confirm'], 409);
    }
    [$give, $want] = plan_cards($plan);
    // 発送・到着の記録で反映済みの面は、二度反映しない
    if ($plan['owner_give_applied_at'] === null) apply_plan_give($pdo, $uid, $give);
    if ($plan['owner_want_applied_at'] === null) apply_plan_want($pdo, $uid, $want);
    $now = time();
    $pdo->prepare("UPDATE trade_plans SET status = 'done', owner_give_applied_at = COALESCE(owner_give_applied_at, ?),
        owner_want_applied_at = COALESCE(owner_want_applied_at, ?), updated_at = ? WHERE id = ?")
        ->execute([$now, $now, $now, $id]);
    $pdo->commit();
    json_out(['ok' => true]);
}
