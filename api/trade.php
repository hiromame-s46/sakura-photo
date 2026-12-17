<?php
/** 募集一覧・編集はログインが必要。共有トークンで募集1件を閲覧できる。 */
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
header('Cache-Control: private, no-store');
// 招待制ではゲスト向けのプレビュー・共有リンク・画像も非公開。
if (photo_invite_only()) require_user_id();
header('X-Robots-Tag: noindex, nofollow');
$today = (new DateTimeImmutable('now', new DateTimeZone('Asia/Tokyo')))->format('Y-m-d');

function trade_text(array $body, string $key, int $max): string {
    $value = $body[$key] ?? '';
    if (!is_string($value) || mb_strlen($value) > $max) json_out(['error' => 'invalid_trade'], 400);
    return trim($value);
}

function trade_items(PDO $pdo, $input): array {
    if (!is_array($input)) json_out(['error' => 'invalid_trade'], 400);
    if (count($input) > 30) json_out(['error' => 'trade_items_limit'], 400);
    if ($input === []) return [];
    $quantities = [];
    $priority = [];
    foreach ($input as $item) {
        $id = filter_var($item['catalog_id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
        $qty = filter_var($item['quantity'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 99]]);
        if (!$id || !$qty || isset($quantities[$id])) json_out(['error' => 'invalid_trade'], 400);
        $quantities[$id] = $qty;
        if (($item['priority'] ?? false) === true) $priority[$id] = true;
    }
    $placeholders = implode(', ', array_fill(0, count($quantities), '?'));
    $stmt = catalog_db()->prepare(
        "SELECT c.id AS catalog_id, m.name AS member_name, k.name AS kind_name, c.pose
         FROM photos_catalog c JOIN photos_members m ON m.id = c.member_id JOIN photos_kinds k ON k.id = c.kind_id
         WHERE c.id IN ($placeholders)"
    );
    $stmt->execute(array_keys($quantities));
    $cards = [];
    foreach ($stmt->fetchAll() as $row) {
        $id = (int)$row['catalog_id'];
        $cards[$id] = ['quantity' => $quantities[$id]] + $row + (isset($priority[$id]) ? ['priority' => true] : []);
    }
    if (count($cards) !== count($quantities)) json_out(['error' => 'invalid_trade'], 400);
    return array_map(fn($id) => $cards[$id], array_keys($quantities));
}

function trade_listing(array $row): array {
    $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    $dates = $payload['dates'] ?? (empty($row['live_date']) ? [] : [$row['live_date']]);
    return [
        'dates' => $dates, 'modes' => $payload['modes'] ?? [$payload['mode']],
        'token' => $row['token'], 'revision' => (int)$row['revision'],
        'date' => $row['live_date'] ?? '', 'updated_at' => (int)$row['updated_at'],
    ] + $payload + ['visibility' => 'public', 'paused' => false];
}

function save_trade_contact(PDO $pdo, int $uid, string $contact): void {
    $update = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? 'ON DUPLICATE KEY UPDATE contact = VALUES(contact)'
        : 'ON CONFLICT(user_id) DO UPDATE SET contact = excluded.contact';
    $stmt = $pdo->prepare("INSERT INTO trade_contacts (user_id, contact) VALUES (?, ?) $update");
    $stmt->execute([$uid, $contact]);
}

function trade_image_index(PDO $pdo, array $tokens): array {
    $images = [];
    foreach (array_chunk($tokens, 500) as $chunk) {
        $marks = implode(',', array_fill(0, count($chunk), '?'));
        $stmt = $pdo->prepare("SELECT listing_token, catalog_id FROM trade_listing_images WHERE listing_token IN ($marks)");
        $stmt->execute($chunk);
        while ($image = $stmt->fetch()) {
            $images[$image['listing_token']][] = (int)$image['catalog_id'];
        }
    }
    return $images;
}

/** 交換予定で確定している枚数を、募集の譲カードに committed として添える */
function attach_plan_commitments(array $listing, array $committed): array {
    foreach ($listing['give'] as &$card) {
        $qty = (int)($committed[(int)$card['catalog_id']] ?? 0);
        if ($qty > 0) $card['committed'] = $qty;
    }
    unset($card);
    return $listing;
}

/** 募集の所有者の Buddies Account アイコン URL（user_id => URL）。未設定・取得失敗は欠落させる */
function trade_owner_icons(array $rows): array {
    $icons = [];
    if (!account_mode()) return $icons;
    $ids = [];
    foreach ($rows as $row) {
        $id = (int)($row['user_id'] ?? 0);
        if ($id > 0) $ids[$id] = true;
    }
    if (!$ids) return $icons;
    try {
        account_libs();
        $accountPdo = satellite_security_db();
        $placeholders = implode(', ', array_fill(0, count($ids), '?'));
        $stmt = $accountPdo->prepare("SELECT id, user_icon FROM buddies_account WHERE id IN ($placeholders)");
        $stmt->execute(array_keys($ids));
        foreach ($stmt->fetchAll() as $user) {
            $icon = $user['user_icon'] ?? null;
            if (is_string($icon) && $icon !== '') $icons[(int)$user['id']] = $icon;
        }
    } catch (Throwable $e) {
        error_log('[photos trade] owner icons: ' . $e->getMessage());
    }
    return $icons;
}

$method = $_SERVER['REQUEST_METHOD'];
if ($method === 'GET' && ($_GET['action'] ?? '') === 'image_quota') {
    require_once __DIR__ . '/trade-exchange-images.php';
    $uid = require_user_id();
    json_out(['used' => trade_image_usage(db(), $uid, $today), 'limit' => TRADE_IMAGE_LIMIT]);
}
if (($_GET['action'] ?? '') === 'listing_image') {
    require __DIR__ . '/trade-listing-images.php';
    if ($method === 'GET') download_listing_image(db(), $today);
    json_out(['error' => 'method_not_allowed'], 405);
}
if (($_GET['action'] ?? '') === 'exchange_image') {
    require __DIR__ . '/trade-exchange-images.php';
    $uid = require_user_id();
    if ($method === 'GET') download_exchange_image(db(), $uid);
    json_out(['error' => 'method_not_allowed'], 405);
}
if ($method === 'GET' && ($_GET['action'] ?? '') === 'plans') {
    require_once __DIR__ . '/trade-plans.php';
    get_trade_plans(db(), require_user_id());
}
if ($method === 'GET' && ($_GET['action'] ?? '') === 'chat') {
    require_once __DIR__ . '/trade-chat.php';
    get_trade_chat(db(), require_user_id());
}
if ($method === 'GET' && ($_GET['action'] ?? '') === 'exchange_preview') {
    require_once __DIR__ . '/trade-exchange.php';
    preview_trade_exchange(db(), current_user_id(), $today);
}
if ($method === 'GET' && ($_GET['action'] ?? '') === 'push_key') {
    require_once __DIR__ . '/trade-push.php';
    require_user_id();
    get_push_key();
}
if ($method === 'GET' && in_array($_GET['action'] ?? '', ['threads', 'thread', 'unread', 'chat_private'], true)) {
    require_once __DIR__ . '/trade-threads.php';
    if ($_GET['action'] === 'unread') count_unread_threads(db(), require_user_id());
    if ($_GET['action'] === 'chat_private') get_chat_private(db(), require_user_id());
    if ($_GET['action'] === 'threads') list_trade_threads(db(), require_user_id());
    get_trade_thread(db(), require_user_id());
}
if ($method === 'GET' && (isset($_GET['exchange']) || ($_GET['action'] ?? '') === 'history')) {
    require_once __DIR__ . '/trade-exchange.php';
    get_trade_exchange(db(), require_user_id(), $today);
}
// コレクションの詳細では、本人の譲・求だけを取得する。
if ($method === 'GET' && ($_GET['action'] ?? '') === 'own_items') {
    $uid = require_user_id();
    $stmt = db()->prepare('SELECT * FROM trade_listings WHERE user_id = ?');
    $stmt->execute([$uid]);
    $row = $stmt->fetch();
    json_out(['own' => $row ? array_intersect_key(trade_listing($row),
        array_flip(['token', 'revision', 'give', 'want'])) : null]);
}
const TRADE_GUEST_PREVIEW = 3;
if ($method === 'GET') {
    require_once __DIR__ . '/trade-listing-images.php';
    $token = $_GET['token'] ?? null;
    if ($token !== null && (!is_string($token) || !preg_match('/^[a-f0-9]{32}$/D', $token))) {
        json_out(['error' => 'invalid_trade'], 400);
    }

    // 公開中の募集一覧と共有リンクは、ログインしていなくても見られる
    $uid = current_user_id();
    $pdo = db();
    $own = null;
    if ($uid !== null) {
        $mine = $pdo->prepare('SELECT * FROM trade_listings WHERE user_id = ?');
        $mine->execute([$uid]);
        $own = $mine->fetch() ?: null;
    }
    if ($token !== null) {
        $stmt = $pdo->prepare('SELECT * FROM trade_listings WHERE token = ? AND (live_date IS NULL OR live_date >= ?)');
        $stmt->execute([$token, $today]);
        $row = $stmt->fetch();
        $listing = $row ? trade_listing($row) : null;
        $images = trade_image_index($pdo, [$token]);
        $icons = trade_owner_icons(array_filter([$row ?: null, $own ?: null]));
        require_once __DIR__ . '/trade-reviews.php';
        $reviewMap = trade_review_summaries($pdo, array_filter([(int)($row['user_id'] ?? 0), (int)($own['user_id'] ?? 0)]));
        if ($listing) {
            $listing['image_ids'] = $images[$token] ?? [];
            $listing['icon'] = $icons[(int)$row['user_id']] ?? null;
            $listing['rating'] = $reviewMap[(int)$row['user_id']] ?? ['average' => null, 'count' => 0];
            $listing += trade_image_access($token);
        }
        $owned = $own && $own['token'] === $token ? trade_listing($own) : null;
        if ($owned) {
            $owned['image_ids'] = $images[$token] ?? [];
            $owned['icon'] = $icons[(int)$own['user_id']] ?? null;
            $owned['rating'] = $reviewMap[(int)$own['user_id']] ?? ['average' => null, 'count' => 0];
            $owned += trade_image_access($token);
        }
        require_once __DIR__ . '/trade-plans.php';
        $commitMap = plans_commitments_map($pdo, array_filter([(int)($row['user_id'] ?? 0), (int)($own['user_id'] ?? 0)]));
        if ($listing) $listing = attach_plan_commitments($listing, $commitMap[(int)$row['user_id']] ?? []);
        if ($owned) $owned = attach_plan_commitments($owned, $commitMap[(int)$own['user_id']] ?? []);
        json_out([
            'own' => $owned,
            'listings' => $listing && !$listing['paused'] && ($uid === null || (int)$row['user_id'] !== $uid) ? [$listing] : [],
            'today' => $today,
        ]);
    }

    $stmt = $pdo->prepare(
        'SELECT * FROM trade_listings WHERE user_id <> ? AND (live_date IS NULL OR live_date >= ?)
         ORDER BY updated_at DESC, token'
    );
    $stmt->execute([$uid ?? 0, $today]);
    // 非公開・停止中の募集は、画像・評価・交換予定の取得前に除外する。
    $rows = [];
    $total = 0;
    while ($row = $stmt->fetch()) {
        $listing = trade_listing($row);
        if ($listing['paused'] || $listing['visibility'] !== 'public') continue;
        $total++;
        if ($uid === null && $total > TRADE_GUEST_PREVIEW) continue;
        $rows[] = ['user_id' => $row['user_id'], 'token' => $row['token'], 'listing' => $listing];
    }
    $savedContact = '';
    if ($uid !== null) {
        $contact = $pdo->prepare('SELECT contact FROM trade_contacts WHERE user_id = ?');
        $contact->execute([$uid]);
        $savedContact = $contact->fetchColumn() ?: '';
    }
    $images = $uid === null ? [] : trade_image_index($pdo, array_merge(array_column($rows, 'token'), $own ? [$own['token']] : []));
    $icons = trade_owner_icons(array_merge($rows, $own ? [$own] : []));
    require_once __DIR__ . '/trade-reviews.php';
    $reviewMap = trade_review_summaries($pdo, array_merge(array_column($rows, 'user_id'), $own ? [(int)$own['user_id']] : []));
    require_once __DIR__ . '/trade-plans.php';
    $commitMap = plans_commitments_map($pdo, array_merge(array_column($rows, 'user_id'), $own ? [(int)$own['user_id']] : []));
    $withImages = static function (array $row) use ($images, $icons, $commitMap, $reviewMap, $uid): array {
        $listing = $row['listing'] ?? trade_listing($row);
        $listing['image_ids'] = $images[$listing['token']] ?? [];
        $listing['icon'] = $icons[(int)$row['user_id']] ?? null;
        $listing['rating'] = $reviewMap[(int)$row['user_id']] ?? ['average' => null, 'count' => 0];
        if ($uid !== null) $listing += trade_image_access($listing['token']);
        return attach_plan_commitments($listing, $commitMap[(int)$row['user_id']] ?? []);
    };
    $listings = array_map($withImages, $rows);
    if ($uid === null) {
        // ログイン前はお試し表示: 新しい募集を少しだけ、連絡先・ひとこと・画像・共有リンクを伏せて返す
        json_out_revalidate([
            'preview' => true,
            'total' => $total,
            'own' => null,
            'saved_contact' => '',
            'listings' => array_map(static function (array $listing): array {
                unset($listing['img_exp'], $listing['img_sig']);
                return ['token' => substr(hash('sha256', 'guest-preview:' . $listing['token']), 0, 32),
                    'contact' => '', 'note' => '', 'image_ids' => []] + $listing;
            }, $listings),
            'today' => $today,
        ]);
    }
    json_out_revalidate([
        'saved_contact' => $savedContact,
        'own' => $own ? $withImages($own) : null,
        'listings' => $listings,
        'today' => $today,
    ]);
}
if ($method !== 'POST') json_out(['error' => 'method_not_allowed'], 405);
$uid = require_user_id();
$pdo = db();
$body = json_post(32768);
$action = $body['action'] ?? '';
if (in_array($action, ['start_exchange', 'complete_exchange', 'start_plan_exchange', 'confirm_exchange', 'return_exchange'], true)) {
    require_once __DIR__ . '/trade-exchange.php';
    if ($action === 'start_exchange') start_trade_exchange($pdo, $uid, $body, $today);
    if ($action === 'confirm_exchange') confirm_trade_exchange($pdo, $uid, $body, $today);
    if ($action === 'return_exchange') return_trade_exchange($pdo, $uid, $body);
    if ($action === 'start_plan_exchange') start_plan_exchange($pdo, $uid, $body, $today);
    complete_trade_exchange($pdo, $uid, $body, $today);
}
if (in_array($action, ['exchange_join', 'exchange_join_confirm'], true)) {
    require_once __DIR__ . '/trade-exchange.php';
    if ($action === 'exchange_join') join_exchange_by_code($pdo, $uid, $body, $today);
    confirm_exchange_join($pdo, $uid, $body);
}
if (in_array($action, ['push_subscribe', 'push_unsubscribe'], true)) {
    require_once __DIR__ . '/trade-push.php';
    if ($action === 'push_subscribe') save_push_subscription($pdo, $uid, $body);
    delete_push_subscription($pdo, $uid, $body);
}
if (in_array($action, ['plan_handover', 'plan_confirm', 'plan_agree', 'plan_handover_confirm', 'plan_share'], true)) {
    require_once __DIR__ . '/trade-shared-plans.php';
    if ($action === 'plan_handover') prepare_shared_plan_handover($pdo, $uid, $body);
    if ($action === 'plan_share') share_trade_plan($pdo, $uid, $body);
    if ($action === 'plan_handover_confirm') handover_shared_plan($pdo, $uid, $body);
    agree_shared_plan($pdo, $uid, $body);
}
if (in_array($action, ['plan_save', 'plan_cancel', 'plan_delete', 'plan_complete', 'plan_progress'], true)) {
    require_once __DIR__ . '/trade-plans.php';
    if ($action === 'plan_progress') progress_trade_plan($pdo, $uid, $body);
    if ($action === 'plan_save') save_trade_plan($pdo, $uid, $body);
    if ($action === 'plan_cancel') cancel_trade_plan($pdo, $uid, $body);
    if ($action === 'plan_delete') delete_trade_plan($pdo, $uid, $body);
    require_once __DIR__ . '/trade-settlement.php';
    complete_trade_plan($pdo, $uid, $body);
}
if (in_array($action, ['thread_open', 'thread_exchange', 'thread_send', 'thread_edit', 'thread_react', 'thread_unblock', 'thread_delete', 'thread_restore', 'thread_block'], true)) {
    require_once __DIR__ . '/trade-threads.php';
    if ($action === 'thread_open') open_trade_thread($pdo, $uid, $body);
    if ($action === 'thread_edit') edit_trade_thread_message($pdo, $uid, $body);
    if ($action === 'thread_react') react_trade_thread_message($pdo, $uid, $body);
    if ($action === 'thread_unblock') unblock_trade_thread($pdo, $uid, $body);
    if ($action === 'thread_block') block_trade_thread($pdo, $uid, $body);
    if ($action === 'thread_restore') restore_trade_thread($pdo, $uid, $body);
    if ($action === 'thread_delete') delete_trade_threads($pdo, $uid, $body);
    if ($action === 'thread_exchange') open_exchange_thread($pdo, $uid, $body);
    send_trade_thread($pdo, $uid, $body);
}
if ($action === 'review_submit') {
    require_once __DIR__ . '/trade-reviews.php';
    submit_trade_review($pdo, $uid, $body);
}
if ($action === 'chat_report') {
    require_once __DIR__ . '/trade-chat-report.php';
    report_trade_chat($pdo, $uid, $body);
}
if ($action === 'chat_send') {
    require_once __DIR__ . '/trade-chat.php';
    send_trade_chat($pdo, $uid, $body);
}
if ($action === 'share_exchange_image') {
    require __DIR__ . '/trade-exchange-images.php';
    share_exchange_image($pdo, $uid, $body, $today);
}
if ($action === 'share_listing_image') {
    require __DIR__ . '/trade-listing-images.php';
    share_listing_image($pdo, $uid, $body, $today);
}
if ($action === 'unshare_listing_images') {
    require __DIR__ . '/trade-listing-images.php';
    unshare_listing_images($pdo, $uid, $body);
}
if ($action === 'reserve_exchange_image') {
    require __DIR__ . '/trade-exchange-images.php';
    reserve_exchange_image($pdo, $uid, $body);
}
if ($action === 'save_exchange_image') {
    require __DIR__ . '/trade-exchange-images.php';
    save_exchange_image($pdo, $uid, $body);
}
if ($action === 'report') {
    require __DIR__ . '/trade-report.php';
    report_trade($pdo, $uid, $body, $today);
}
if ($action === 'save_contact') {
    $contact = ltrim(trade_text($body, 'contact', 16), '@');
    if (!preg_match('/^[a-zA-Z0-9_]{1,15}$/D', $contact)) json_out(['error' => 'invalid_trade'], 400);
    save_trade_contact($pdo, $uid, $contact);
    json_out(['ok' => true]);
}
$revision = filter_var($body['revision'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
$token = $body['token'] ?? '';
if ($revision === false || !is_string($token)) json_out(['error' => 'invalid_trade'], 400);
if ($action === 'settle') {
    require __DIR__ . '/trade-settlement.php';
    settle_trade($pdo, $uid, $body, $token, $revision);
}
if ($action === 'close') {
    $pdo->beginTransaction();
    $stmt = $pdo->prepare('DELETE FROM trade_listings WHERE user_id = ? AND token = ? AND revision = ?');
    $stmt->execute([$uid, $token, $revision]);
    if (!$stmt->rowCount()) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }
    $pdo->prepare('DELETE FROM trade_listing_images WHERE listing_token = ?')->execute([$token]);
    $pdo->commit();
    json_out(['ok' => true]);
}
if ($action === 'rotate_link') {
    $pdo->beginTransaction();
    $nextToken = bin2hex(random_bytes(16));
    $stmt = $pdo->prepare('UPDATE trade_listings SET token = ?, revision = revision + 1
        WHERE user_id = ? AND token = ? AND revision = ? AND (live_date IS NULL OR live_date >= ?)');
    $stmt->execute([$nextToken, $uid, $token, $revision, $today]);
    if (!$stmt->rowCount()) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }
    $pdo->prepare('UPDATE trade_listing_images SET listing_token = ? WHERE listing_token = ?')->execute([$nextToken, $token]);
    $pdo->commit();
    json_out(['ok' => true, 'token' => $nextToken]);
}
if ($action === 'set_paused') {
    if (!is_bool($body['paused'] ?? null)) json_out(['error' => 'invalid_trade'], 400);
    $current = $pdo->prepare('SELECT payload FROM trade_listings WHERE user_id = ? AND token = ? AND revision = ?');
    $current->execute([$uid, $token, $revision]);
    $raw = $current->fetchColumn();
    if ($raw === false) json_out(['error' => 'trade_changed'], 409);
    $listing = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
    $listing['paused'] = $body['paused'];
    $update = $pdo->prepare('UPDATE trade_listings SET payload = ?, revision = revision + 1, updated_at = ?
        WHERE user_id = ? AND token = ? AND revision = ?');
    $update->execute([json_encode($listing, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), time(), $uid, $token, $revision]);
    if (!$update->rowCount()) json_out(['error' => 'trade_changed'], 409);
    json_out(['ok' => true]);
}
if ($action !== 'publish') json_out(['error' => 'unknown_action'], 400);

$alias = trade_text($body, 'alias', 30);
$contact = ltrim(trade_text($body, 'contact', 16), '@');
$legacyMode = trade_text($body, 'mode', 5);
$modes = $body['modes'] ?? [$legacyMode];
$note = trade_text($body, 'note', 220);
$visibility = $body['visibility'] ?? 'public';
if ($alias === '' || ($contact !== '' && !preg_match('/^[a-zA-Z0-9_]{1,15}$/D', $contact)) || !is_array($modes) || !$modes
    || count($modes) > 2 || array_diff($modes, ['mail', 'live']) || count(array_unique($modes)) !== count($modes)
    || !in_array($visibility, ['public', 'link'], true)) {
    json_out(['error' => 'invalid_trade'], 400);
}
$mode = in_array('live', $modes, true) ? 'live' : 'mail';
$date = null;
$dates = [];
$event = $venue = $rules = '';
if (in_array('live', $modes, true)) {
    $dates = $body['dates'] ?? [trade_text($body, 'date', 10)];
    $event = trade_text($body, 'event', 60);
    // 会場名は任意（入力欄は廃止。以前の募集の値は残す）。公式案内への同意は求めない
    $venue = trade_text($body, 'venue', 60);
    if (!is_array($dates) || !$dates || count($dates) > 30 || $event === '') json_out(['error' => 'invalid_live'], 400);
    foreach ($dates as $day) {
        if (!is_string($day) || strlen($day) !== 10) json_out(['error' => 'invalid_live'], 400);
        $parsed = DateTimeImmutable::createFromFormat('!Y-m-d', $day);
        if (!$parsed || $parsed->format('Y-m-d') !== $day || $day < $today) json_out(['error' => 'invalid_live'], 400);
    }
    $dates = array_values(array_unique($dates));
    sort($dates);
    $date = in_array('mail', $modes, true) ? null : end($dates);
}
$give = array_map(fn($card) => array_diff_key($card, ['priority' => true]), trade_items($pdo, $body['give'] ?? []));
$want = trade_items($pdo, $body['want'] ?? []);
// 取引条件は決まった選択肢だけ受け付ける（自由記述は note）。郵送専用の条件は郵送を選んだときだけ残す
$terms = $body['terms'] ?? [];
$termKeys = ['rate', 'oneone', 'bulk', 'sleeve', 'sameday', 'tracked'];
if (!is_array($terms) || array_diff($terms, $termKeys) || count(array_unique($terms)) !== count($terms)) {
    json_out(['error' => 'invalid_trade'], 400);
}
if (!in_array('mail', $modes, true)) $terms = array_diff($terms, ['sameday', 'tracked']);
$terms = array_values(array_intersect($termKeys, $terms));
if (!$give && !$want) json_out(['error' => 'trade_items_required'], 400);
if ($give) {
    $stock = $pdo->prepare('SELECT catalog_id, SUM(quantity) AS total FROM holdings WHERE user_id = ? GROUP BY catalog_id');
    $stock->execute([$uid]);
    $quantities = array_column($stock->fetchAll(), 'total', 'catalog_id');
    foreach ($give as $card) {
        if (($quantities[$card['catalog_id']] ?? 0) < $card['quantity']) json_out(['error' => 'trade_stock'], 400);
    }
}
if (array_intersect(array_column($give, 'catalog_id'), array_column($want, 'catalog_id'))) {
    json_out(['error' => 'trade_overlap'], 400);
}
require_once __DIR__ . '/trade-plans.php';
foreach (plan_commitments($pdo, $uid) as $committedId => $committedQty) {
    $listedQty = 0;
    foreach ($give as $card) {
        if ((int)$card['catalog_id'] === $committedId) { $listedQty = (int)$card['quantity']; break; }
    }
    // 募集に載せていない写真の交換予定は、募集と無関係なので妨げない（数枚だけ交換の予定など）。
    // 載せている写真は、確定分を下回る枚数にしない（残りが負にならないように）
    if ($listedQty > 0 && $committedQty > $listedQty) json_out(['error' => 'trade_plan_conflict'], 409);
}
$paused = false;
if ($revision !== 0) {
    $current = $pdo->prepare('SELECT payload FROM trade_listings WHERE user_id = ? AND token = ? AND revision = ?');
    $current->execute([$uid, $token, $revision]);
    $raw = $current->fetchColumn();
    if ($raw === false) json_out(['error' => 'trade_changed'], 409);
    $previous = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
    $paused = $previous['paused'] ?? false;
    if ($mode === 'live' && $previous['event'] === $event && $previous['venue'] === $venue) {
        $rules = $previous['rules'] ?? '';
    }
    if (!array_key_exists('visibility', $body)) $visibility = $previous['visibility'] ?? 'public';
}
// 交換するときに渡す写真の画像も相手に渡すか（QR を出すたびに聞かず、募集の設定で決めておく）
$share_images = array_key_exists('share_images', $body) ? $body['share_images'] !== false : (($previous ?? [])['share_images'] ?? true);
// 募集を見た人からの櫻フォト内メッセージ（新しい相談）を受け付けるか。既に始まった会話はそのまま続く
$accept_messages = array_key_exists('accept_messages', $body) ? $body['accept_messages'] !== false : (($previous ?? [])['accept_messages'] ?? true);
$payload = json_encode(compact('alias', 'contact', 'mode', 'modes', 'dates', 'note', 'terms', 'event', 'venue', 'rules', 'give', 'want', 'visibility', 'paused', 'share_images', 'accept_messages'), JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
$pdo->beginTransaction();
if ($revision === 0) {
    $token = bin2hex(random_bytes(16));
    try {
        $stmt = $pdo->prepare('INSERT INTO trade_listings (user_id, token, revision, live_date, payload, updated_at) VALUES (?, ?, 1, ?, ?, ?)');
        $stmt->execute([$uid, $token, $date, $payload, time()]);
    } catch (PDOException $e) {
        $pdo->rollBack();
        if ((string)$e->getCode() !== '23000') throw $e;
        json_out(['error' => 'trade_changed'], 409);
    }
} else {
    $stmt = $pdo->prepare('UPDATE trade_listings SET revision = revision + 1, live_date = ?, payload = ?, updated_at = ? WHERE user_id = ? AND token = ? AND revision = ?');
    $stmt->execute([$date, $payload, time(), $uid, $token, $revision]);
    if (!$stmt->rowCount()) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }
}
$ids = array_column($give, 'catalog_id');
$prune = 'DELETE FROM trade_listing_images WHERE listing_token = ?';
if ($ids) $prune .= ' AND catalog_id NOT IN (' . implode(', ', array_fill(0, count($ids), '?')) . ')';
$pdo->prepare($prune)->execute([$token, ...$ids]);
if ($contact !== '') save_trade_contact($pdo, $uid, $contact);
$pdo->commit();
json_out(['ok' => true, 'token' => $token]);
