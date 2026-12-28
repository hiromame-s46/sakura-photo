<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-settlement.php';
require_once __DIR__ . '/trade-exchange-images.php';
require_once __DIR__ . '/trade-plans.php';

function exchange_token(mixed $token): string {
    if (!is_string($token) || !preg_match('/^[a-f0-9]{32}$/D', $token)) {
        json_out(['error' => 'invalid_trade'], 400);
    }
    return $token;
}

function exchange_row(PDO $pdo, string $token, bool $lock = false): ?array {
    $sql = 'SELECT * FROM trade_exchanges WHERE token = ?';
    if ($lock && $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$token]);
    return $stmt->fetch() ?: null;
}

/* ---- 数字の交換コード（8桁）と、入力後に出るワンタイムパスワード（4桁） ----
   相手が8桁を入力すると、表示している側の画面に4桁が自動で出る。相手がそれを入力して初めて参加できる
   （その場で画面を見ている人だけが参加でき、8桁を当て推量した人は参加できない）。 */
const EXCHANGE_JOIN_TTL = 180;        // 4桁の有効時間（秒）
const EXCHANGE_JOIN_MAX_TRIES = 5;    // 4桁の入力ミスの上限（超えたら入力し直し）
const EXCHANGE_CODE_TRIES = 10;       // 8桁の入力ミスの上限（10分あたり・1人）

function ensure_exchange_code_columns(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    // proposal: 読み取った人が入力した「自分が渡す写真と枚数」。見せた人が確かめて完了するまで所持は動かさない
    foreach (['code CHAR(8)', 'join_user BIGINT', 'join_name VARCHAR(80)', 'join_otp CHAR(4)', 'join_at BIGINT', 'join_tries INTEGER NOT NULL DEFAULT 0',
        'proposal TEXT', 'proposal_rev INTEGER NOT NULL DEFAULT 0'] as $column) {
        try { $pdo->exec('ALTER TABLE trade_exchanges ADD COLUMN ' . $column); } catch (Throwable $e) { /* 既にある */ }
    }
    try { $pdo->exec('CREATE INDEX trade_exchanges_code ON trade_exchanges (code)'); } catch (Throwable $e) { /* 既にある */ }
    $pdo->exec('CREATE TABLE IF NOT EXISTS trade_code_tries (user_id BIGINT NOT NULL, at BIGINT NOT NULL)');
}

/** 期限内の交換と重ならない8桁を作る */
function new_exchange_code(PDO $pdo): string {
    ensure_exchange_code_columns($pdo);
    $check = $pdo->prepare('SELECT 1 FROM trade_exchanges WHERE code = ? AND completed_at IS NULL AND expires_at >= ?');
    for ($i = 0; $i < 20; $i++) {
        $code = sprintf('%08d', random_int(0, 99999999));
        $check->execute([$code, time()]);
        if (!$check->fetchColumn()) return $code;
    }
    throw new RuntimeException('exchange_code_exhausted');
}

function exchange_code_value(mixed $code): string {
    if (!is_string($code) || !preg_match('/^\d{8}$/D', $code)) json_out(['error' => 'exchange_unavailable'], 404);
    return $code;
}

/** 相手が8桁を入力した。表示している側に出す4桁を作る */
function join_exchange_by_code(PDO $pdo, int $uid, array $body, string $today): never {
    ensure_exchange_code_columns($pdo);
    $now = time();
    $tries = $pdo->prepare('SELECT COUNT(*) FROM trade_code_tries WHERE user_id = ? AND at >= ?');
    $tries->execute([$uid, $now - 600]);
    if ((int)$tries->fetchColumn() >= EXCHANGE_CODE_TRIES) json_out(['error' => 'rate_limited'], 429);
    $code = exchange_code_value($body['code'] ?? null);
    $stmt = $pdo->prepare('SELECT * FROM trade_exchanges WHERE code = ? AND completed_at IS NULL AND expires_at >= ? LIMIT 1');
    $stmt->execute([$code, $now]);
    $row = $stmt->fetch();
    $usable = $row && (int)$row['owner_id'] !== $uid
        && ($row['partner_id'] === null || (int)$row['partner_id'] === $uid)
        && pending_exchange_available($pdo, $row, $today);
    if (!$usable) {
        $pdo->prepare('INSERT INTO trade_code_tries (user_id, at) VALUES (?, ?)')->execute([$uid, $now]);
        $pdo->prepare('DELETE FROM trade_code_tries WHERE at < ?')->execute([$now - 3600]);
        json_out(['error' => 'exchange_unavailable'], 404);
    }
    // すでに参加済みの本人なら、そのまま開ける
    if ($row['partner_id'] !== null) json_out(['token' => $row['token']]);
    $pdo->prepare('UPDATE trade_exchanges SET join_user = ?, join_name = ?, join_otp = ?, join_at = ?, join_tries = 0 WHERE token = ?')
        ->execute([$uid, exchange_partner_name($pdo, $uid), sprintf('%04d', random_int(0, 9999)), $now, $row['token']]);
    json_out(['pending' => true, 'expires_in' => EXCHANGE_JOIN_TTL]);
}

/** 相手が、表示している側の画面に出た4桁を入力した */
function confirm_exchange_join(PDO $pdo, int $uid, array $body): never {
    ensure_exchange_code_columns($pdo);
    $code = exchange_code_value($body['code'] ?? null);
    $otp = $body['otp'] ?? null;
    if (!is_string($otp) || !preg_match('/^\d{4}$/D', $otp)) json_out(['error' => 'otp_wrong'], 400);
    $now = time();
    $stmt = $pdo->prepare('SELECT * FROM trade_exchanges WHERE code = ? AND completed_at IS NULL AND expires_at >= ? AND join_user = ? AND join_at >= ? LIMIT 1');
    $stmt->execute([$code, $now, $uid, $now - EXCHANGE_JOIN_TTL]);
    $row = $stmt->fetch();
    if (!$row || $row['partner_id'] !== null) json_out(['error' => 'otp_expired'], 410);
    if (!hash_equals((string)$row['join_otp'], $otp)) {
        $left = EXCHANGE_JOIN_MAX_TRIES - (int)$row['join_tries'] - 1;
        if ($left <= 0) {
            $pdo->prepare('UPDATE trade_exchanges SET join_user = NULL, join_name = NULL, join_otp = NULL, join_at = NULL, join_tries = 0 WHERE token = ?')->execute([$row['token']]);
            json_out(['error' => 'otp_locked'], 429);
        }
        $pdo->prepare('UPDATE trade_exchanges SET join_tries = join_tries + 1 WHERE token = ?')->execute([$row['token']]);
        json_out(['error' => 'otp_wrong', 'left' => $left], 400);
    }
    // 参加が決まった。以後この交換は、持ち主とこの相手だけのもの
    $pdo->prepare('UPDATE trade_exchanges SET partner_id = ?, join_user = NULL, join_otp = NULL, join_at = NULL, join_tries = 0 WHERE token = ? AND partner_id IS NULL')
        ->execute([$uid, $row['token']]);
    json_out(['token' => $row['token']]);
}

function public_exchange(array $row, int $uid, ?PDO $pdo = null): array {
    $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    $owner = (int)$row['owner_id'] === $uid;
    return [
        'token' => $row['token'],
        'owner' => $owner,
        'counterparty' => $owner ? ($row['partner_name'] ?? '') : $payload['alias'],
        'counterparty_id' => $owner ? ($row['partner_id'] === null ? null : (int)$row['partner_id']) : (int)$row['owner_id'],
        'give' => $owner ? $payload['give'] : $payload['want'],
        'want' => $owner ? $payload['want'] : $payload['give'],
        'completed_at' => (int)$row['completed_at'],
        'expires_at' => (int)$row['expires_at'],
        'plan' => !empty($payload['plan_id']),
        'code' => $owner ? ($row['code'] ?? null) : null,
        // 持ち主にだけ、相手が8桁を入力したあとの4桁を見せる
        'join' => $owner && $row['completed_at'] === null && $row['partner_id'] === null && !empty($row['join_user'])
            && (int)($row['join_at'] ?? 0) >= time() - EXCHANGE_JOIN_TTL
            ? ['otp' => $row['join_otp'], 'name' => (string)($row['join_name'] ?? '')] : null,
        'images' => $pdo && $row['completed_at'] !== null ? exchange_image_manifest($pdo, $row, $uid) : [],
        // 読み取った人が入力して、見せた人の確認を待っている内容（読み取った人が渡す写真）
        'proposal' => $row['completed_at'] === null && !empty($row['proposal'])
            ? ['cards' => json_decode((string)$row['proposal'], true) ?: [], 'rev' => (int)($row['proposal_rev'] ?? 0)] : null,
    ];
}

/**
 * 読み取った直後に出す「交換カード」用の下見。ログインしていなくても見られる
 * （標準カメラで読んだ人に、ログイン前から中身を見せるため）。
 * 交換の token は推測できない 128 bit の値で、知っているのは QR を見せられた人だけ。
 * 返すのは表示名と写真の名前・枚数・期限だけで、画像や連絡先は含めない。
 */
function preview_trade_exchange(PDO $pdo, ?int $uid, string $today): never {
    $row = exchange_row($pdo, exchange_token($_GET['exchange'] ?? null));
    $available = $row && $row['completed_at'] === null && pending_exchange_available($pdo, $row, $today)
        && ($row['partner_id'] === null || ($uid !== null && in_array($uid, [(int)$row['owner_id'], (int)$row['partner_id']], true)));
    if (!$available) json_out(['error' => 'exchange_unavailable'], 404);
    $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    $strip = fn(array $cards) => array_map(fn($card) => [
        'catalog_id' => (int)$card['catalog_id'],
        'quantity' => (int)$card['quantity'],
        'member_name' => (string)($card['member_name'] ?? ''),
        'kind_name' => (string)($card['kind_name'] ?? ''),
        'pose' => (string)($card['pose'] ?? ''),
    ], $cards);
    json_out(['preview' => [
        'alias' => (string)$payload['alias'],
        // 読み取った人から見た向き: 相手の「譲」を受け取り、相手の「求」を渡す
        'receive' => $strip($payload['give']),
        'give' => $strip($payload['want']),
        'expires_at' => (int)$row['expires_at'],
        'mine' => $uid !== null && (int)$row['owner_id'] === $uid,
        'signed_in' => $uid !== null,
    ]]);
}

function get_trade_exchange(PDO $pdo, int $uid, string $today): never {
    ensure_exchange_code_columns($pdo);
    if (isset($_GET['exchange'])) {
        $row = exchange_row($pdo, exchange_token($_GET['exchange']));
        if (!$row || ($row['completed_at'] === null
            ? (!pending_exchange_available($pdo, $row, $today)
                || ($row['partner_id'] !== null && !in_array($uid, [(int)$row['owner_id'], (int)$row['partner_id']], true)))
            : !in_array($uid, [(int)$row['owner_id'], (int)$row['partner_id']], true))) {
            json_out(['error' => 'exchange_unavailable'], 404);
        }
        json_out(['exchange' => public_exchange($row, $uid, $pdo)]);
    }
    $stmt = $pdo->prepare('SELECT * FROM trade_exchanges WHERE completed_at IS NOT NULL
        AND (owner_id = ? OR partner_id = ?) ORDER BY completed_at DESC, token LIMIT 100');
    $stmt->execute([$uid, $uid]);
    require_once __DIR__ . '/trade-reviews.php';
    json_out(['history' => trade_review_history($pdo, $stmt->fetchAll(), $uid)]);
}

function live_exchange_listing(PDO $pdo, int $uid, string $token, int $revision, string $today, bool $lock = false): ?array {
    $sql = 'SELECT * FROM trade_listings WHERE user_id = ? AND token = ? AND revision = ? AND (live_date IS NULL OR live_date >= ?)';
    if ($lock && $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$uid, $token, $revision, $today]);
    $row = $stmt->fetch();
    if (!$row) return null;
    $listing = trade_listing($row);
    return $listing['paused'] ? null : $listing;
}

function pending_exchange_available(PDO $pdo, array $row, string $today, bool $lock = false): bool {
    if ((int)$row['expires_at'] < time()) return false;
    $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    if (!empty($payload['plan_id'])) {
        // 編集・再発行・発送後には古い QR で交換できない。
        ensure_trade_plans_table($pdo);
        $sql = 'SELECT * FROM trade_plans WHERE id = ? AND user_id = ? AND exchange_token = ?';
        if ($lock && $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
        $stmt = $pdo->prepare($sql);
        $stmt->execute([$payload['plan_id'], (int)$row['owner_id'], $row['token']]);
        $plan = $stmt->fetch();
        return $plan && $plan['status'] === 'planned' && !plan_any_applied($plan);
    }
    $uid = (int)$row['owner_id'];
    $listing = live_exchange_listing($pdo, $uid, $row['listing_token'], (int)$row['listing_revision'], $today, $lock);
    if (!$listing) return false;
    $available = exchangeable_listing($pdo, $uid, $listing);
    foreach (['give', 'want'] as $side) {
        $limits = array_column($available[$side], 'quantity', 'catalog_id');
        foreach ($payload[$side] as $card) {
            if ($card['quantity'] > ($limits[$card['catalog_id']] ?? 0)) return false;
        }
    }
    return true;
}

function start_trade_exchange(PDO $pdo, int $uid, array $body, string $today): never {
    $token = exchange_token($body['token'] ?? null);
    $revision = filter_var($body['revision'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if (!$revision) json_out(['error' => 'invalid_trade'], 400);
    $listing = live_exchange_listing($pdo, $uid, $token, $revision, $today);
    if (!$listing) json_out(['error' => 'trade_changed'], 409);

    $exchange = bin2hex(random_bytes(16));
    $expires = time() + 600;
    $available = exchangeable_listing($pdo, $uid, $listing);
    $payload = array_intersect_key($available, array_flip(['alias', 'give', 'want']));
    if (!$payload['give'] && !$payload['want']) json_out(['error' => 'trade_plan_conflict'], 409);
    // 渡す写真と枚数は、QR を見せる人（渡す側）が決める。募集にある枚数までの中から選ぶ
    if (array_key_exists('give', $body)) {
        $payload['give'] = exchange_pick($body['give'], $payload['give']);
        if (!$payload['give'] && !$payload['want']) json_out(['error' => 'trade_items_required'], 400);
    }
    $code = new_exchange_code($pdo);
    $pdo->prepare('INSERT INTO trade_exchanges (token, owner_id, listing_token, listing_revision, payload, expires_at, code)
        VALUES (?, ?, ?, ?, ?, ?, ?)')->execute([$exchange, $uid, $token, $revision, json_encode($payload, JSON_THROW_ON_ERROR), $expires, $code]);
    json_out(['token' => $exchange, 'expires_at' => $expires, 'code' => $code]);
}

function start_plan_exchange(PDO $pdo, int $uid, array $body, string $today): never {
    $planId = $body['plan_id'] ?? null;
    if (!is_string($planId) || !preg_match('/^[a-f0-9]{32}$/D', $planId)) {
        json_out(['error' => 'invalid_trade'], 400);
    }
    ensure_trade_plans_table($pdo);
    ensure_exchange_code_columns($pdo);
    $pdo->beginTransaction();
    $lock = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? ' FOR UPDATE' : '';
    $stmt = $pdo->prepare('SELECT * FROM trade_plans WHERE id = ? AND user_id = ?' . $lock);
    $stmt->execute([$planId, $uid]);
    $plan = $stmt->fetch();
    if (!$plan || $plan['status'] !== 'planned') json_out(['error' => 'plan_unavailable'], 404);
    if (plan_any_applied($plan)) json_out(['error' => 'plan_already_applied'], 409);
    // 共有の交換予定は相手が決まっているので QR を使わず、ふたりの「受け渡し完了」で確定する
    if (($plan['thread_id'] ?? null) !== null) json_out(['error' => 'plan_shared_confirm'], 409);
    $alias = '';
    $listingToken = str_repeat('0', 32);
    $listingRevision = 0;
    $listing = $pdo->prepare('SELECT token, revision, payload FROM trade_listings WHERE user_id = ?');
    $listing->execute([$uid]);
    if ($row = $listing->fetch()) {
        $listingToken = $row['token'];
        $listingRevision = (int)$row['revision'];
        $alias = (string)(json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR)['alias'] ?? '');
    }
    if ($alias === '') $alias = exchange_partner_name($pdo, $uid);
    $exchange = bin2hex(random_bytes(16));
    $expires = time() + 600;
    $payload = [
        'alias' => $alias,
        'give' => json_decode($plan['give'], true, 512, JSON_THROW_ON_ERROR),
        'want' => json_decode($plan['want'], true, 512, JSON_THROW_ON_ERROR),
        'plan_id' => $planId,
    ];
    $code = new_exchange_code($pdo);
    $pdo->prepare('INSERT INTO trade_exchanges (token, owner_id, listing_token, listing_revision, payload, expires_at, code)
        VALUES (?, ?, ?, ?, ?, ?, ?)')->execute([$exchange, $uid, $listingToken, $listingRevision, json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), $expires, $code]);
    $pdo->prepare('UPDATE trade_plans SET exchange_token = ?, updated_at = ? WHERE id = ?')
        ->execute([$exchange, time(), $planId]);
    $pdo->commit();
    json_out(['token' => $exchange, 'expires_at' => $expires, 'code' => $code]);
}

function exchange_partner_name(PDO $pdo, int $uid): string {
    $account = current_account_user();
    if ($account) return mb_substr($account['display_name'] ?: $account['username'], 0, 80);
    $stmt = $pdo->prepare('SELECT username FROM users WHERE id = ?');
    $stmt->execute([$uid]);
    return mb_substr((string)$stmt->fetchColumn(), 0, 80);
}

/**
 * 完了時に実際に交換する分を、payload の向き（所有者の譲・求）で返す。
 * リクエストの give/want は完了する側の向き（give=自分が渡す、want=自分が受け取る）。
 * 選択が送られてこない場合は payload 全量（従来どおりの全部交換）。
 */
/** pool（写真と上限枚数）の中から、選んだ写真と枚数だけを残す */
function exchange_pick($input, array $pool): array {
    if ($input === null) return [];
    if (!is_array($input) || count($input) > 30) json_out(['error' => 'invalid_trade'], 400);
    $byId = [];
    foreach ($pool as $card) $byId[(int)$card['catalog_id']] = $card;
    $chosen = [];
    foreach ($input as $item) {
        $id = filter_var($item['catalog_id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
        $qty = filter_var($item['quantity'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 99]]);
        if (!$id || !$qty || isset($chosen[$id]) || !isset($byId[$id]) || $qty > (int)$byId[$id]['quantity']) {
            json_out(['error' => 'invalid_trade'], 400);
        }
        $chosen[$id] = $qty;
    }
    $selected = [];
    foreach ($pool as $card) {
        $id = (int)$card['catalog_id'];
        if (isset($chosen[$id])) {
            $card['quantity'] = $chosen[$id];
            $selected[] = $card;
        }
    }
    return $selected;
}

/**
 * 完了する側（QR を読んだ人）が決めた内容。種類と枚数は渡す側が決める:
 * QR を見せた人が渡す写真（payload の give）はそのまま、読んだ人は自分が渡す写真（所有者の求）だけを選ぶ。
 */
function exchange_selection(array $payload, array $body): array {
    if (!array_key_exists('give', $body)) return [$payload['give'], $payload['want']];
    return [$payload['give'], exchange_pick($body['give'], $payload['want'])];
}

function complete_trade_exchange(PDO $pdo, int $uid, array $body, string $today): never {
    $token = exchange_token($body['exchange'] ?? null);
    $initial = exchange_row($pdo, $token);
    if (!$initial) json_out(['error' => 'exchange_unavailable'], 404);
    $owner = (int)$initial['owner_id'];
    if ($owner === $uid) json_out(['error' => 'exchange_self'], 403);
    $initialPayload = json_decode($initial['payload'], true, 512, JSON_THROW_ON_ERROR);
    if (!empty($initialPayload['plan_id'])) {
        // 共有の交換予定の受け渡しは、片方だけで確定させない（ふたりの plan_confirm で確定する）
        ensure_trade_plans_table($pdo);
        $shared = $pdo->prepare('SELECT thread_id FROM trade_plans WHERE id = ?');
        $shared->execute([$initialPayload['plan_id']]);
        if ($shared->fetchColumn()) json_out(['error' => 'plan_shared_confirm'], 409);
    }
    [$selGive, $selWant] = exchange_selection($initialPayload, $body);
    if (!$selGive && !$selWant) json_out(['error' => 'trade_items_required'], 400);
    ensure_exchange_code_columns($pdo);
    $name = exchange_partner_name($pdo, $uid);
    ensure_trade_plans_table($pdo);
    $pdo->beginTransaction();
    $row = exchange_row($pdo, $token, true);
    if (!$row || ($row['partner_id'] !== null && (int)$row['partner_id'] !== $uid)) {
        $pdo->rollBack();
        json_out(['error' => 'exchange_unavailable'], 404);
    }
    if ($row['completed_at'] !== null) {
        $pdo->commit();
        json_out(['ok' => true, 'exchange' => public_exchange($row, $uid, $pdo)]);
    }
    if (!pending_exchange_available($pdo, $row, $today, true)) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }
    // ここではまだ所持を動かさない。見せた人が内容を確かめて「完了」を押したときに確定する（ダブルチェック）。
    // 確認を待つ間に QR の期限が切れないよう、少し延ばす
    $rev = (int)($row['proposal_rev'] ?? 0) + 1;
    $proposal = json_encode($selWant, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    $expires = max((int)$row['expires_at'], time() + 600);
    $pdo->prepare('UPDATE trade_exchanges SET partner_id = ?, partner_name = ?, proposal = ?, proposal_rev = ?, expires_at = ? WHERE token = ?')
        ->execute([$uid, $name, $proposal, $rev, $expires, $token]);
    $pdo->commit();
    $row = exchange_row($pdo, $token);
    json_out(['ok' => true, 'exchange' => public_exchange($row, $uid, $pdo)]);
}

/** 見せた人が、読み取った人の入力（相手が渡す写真）を確かめて交換を完了する。ここで双方の所持が動く */
function confirm_trade_exchange(PDO $pdo, int $uid, array $body, string $today): never {
    $token = exchange_token($body['exchange'] ?? null);
    $expectRev = filter_var($body['rev'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if (!$expectRev) json_out(['error' => 'invalid_trade'], 400);
    ensure_exchange_code_columns($pdo);
    $initial = exchange_row($pdo, $token);
    if (!$initial || (int)$initial['owner_id'] !== $uid || $initial['partner_id'] === null) json_out(['error' => 'exchange_unavailable'], 404);
    $partner = (int)$initial['partner_id'];
    ensure_trade_plans_table($pdo);
    $pdo->beginTransaction();
    lock_collection($pdo, min($uid, $partner));
    lock_collection($pdo, max($uid, $partner));
    $row = exchange_row($pdo, $token, true);
    if ($row['completed_at'] !== null) {
        $pdo->commit();
        json_out(['ok' => true, 'exchange' => public_exchange($row, $uid, $pdo)]);
    }
    // 相手が確認中に内容を直していたら、もう一度確かめてもらう
    if (empty($row['proposal']) || (int)$row['proposal_rev'] !== $expectRev) {
        $pdo->rollBack();
        json_out(['error' => 'exchange_proposal_changed'], 409);
    }
    if (!pending_exchange_available($pdo, $row, $today, true)) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }
    $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    $selGive = $payload['give'];
    $selWant = json_decode((string)$row['proposal'], true, 512, JSON_THROW_ON_ERROR);
    $owner = $uid;
    check_reserved_stock($pdo, $owner, $selGive, $payload['plan_id'] ?? '');
    check_reserved_stock($pdo, $partner, $selWant);
    remove_trade_holdings($pdo, $owner, $selGive);
    remove_trade_holdings($pdo, $partner, $selWant);
    apply_collection_items($pdo, $owner, $selWant);
    apply_collection_items($pdo, $partner, $selGive);
    $copy = $pdo->prepare('INSERT INTO trade_exchange_images (exchange_token, sender_id, catalog_id, webp)
        SELECT ?, owner_id, catalog_id, webp FROM trade_listing_images
        WHERE listing_token = ? AND owner_id = ? AND catalog_id = ?
          AND NOT EXISTS (SELECT 1 FROM trade_exchange_images WHERE exchange_token = ? AND sender_id = ? AND catalog_id = ?)');
    foreach ($selGive as $card) {
        $copy->execute([$token, $row['listing_token'], $owner, $card['catalog_id'], $token, $owner, $card['catalog_id']]);
    }
    // 募集は交換した分だけ減らす（両方空になったら decrement_listing 側で終了する）
    if (empty($payload['plan_id']) || plan_reflects(plan_for_user($pdo, $payload['plan_id'], $owner, true)[0])) {
        decrement_listing($pdo, $owner, $selGive, $selWant);
    }
    $completed = time();
    $payload['give'] = $selGive;
    $payload['want'] = $selWant;
    $payloadJson = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    $pdo->prepare('UPDATE trade_exchanges SET completed_at = ?, payload = ?, proposal = NULL WHERE token = ?')
        ->execute([$completed, $payloadJson, $token]);
    if (!empty($payload['plan_id'])) {
        ensure_trade_plans_table($pdo);
        $pdo->prepare("UPDATE trade_plans SET status = 'done', exchange_token = ?, updated_at = ? WHERE id = ? AND user_id = ?")
            ->execute([$token, $completed, $payload['plan_id'], $owner]);
    }
    $pdo->commit();
    $row = exchange_row($pdo, $token);
    json_out(['ok' => true, 'exchange' => public_exchange($row, $uid, $pdo)]);
}

/** 見せた人が、読み取った人の入力を差し戻す（相手は入力し直せる） */
function return_trade_exchange(PDO $pdo, int $uid, array $body): never {
    $token = exchange_token($body['exchange'] ?? null);
    ensure_exchange_code_columns($pdo);
    $pdo->prepare('UPDATE trade_exchanges SET proposal = NULL WHERE token = ? AND owner_id = ? AND completed_at IS NULL')->execute([$token, $uid]);
    json_out(['ok' => true]);
}
