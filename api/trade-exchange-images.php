<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-exchange.php';
require_once __DIR__ . '/personal-holdings.php';

function trade_image_catalog_id(mixed $value): int {
    return collection_int($value, 1, 2147483647);
}

function exchange_image_manifest(PDO $pdo, array $exchange, int $uid): array {
    $stmt = $pdo->prepare('SELECT catalog_id, saved_at FROM trade_exchange_images
        WHERE exchange_token = ? AND sender_id <> ? ORDER BY catalog_id');
    $stmt->execute([$exchange['token'], $uid]);
    return array_map(static fn($row) => [
        'catalog_id' => (int)$row['catalog_id'], 'saved' => $row['saved_at'] !== null,
    ], $stmt->fetchAll());
}

/** 渡す写真として共有する、自分の Drive の画像参照 */
function trade_drive_source(PDO $pdo, int $uid, int $catalogId): string {
    $stmt = $pdo->prepare("SELECT vault_image_id FROM holdings WHERE user_id = ? AND catalog_id = ? AND quantity > 0
        AND vault_image_id LIKE 'drive:%' ORDER BY id LIMIT 1");
    $stmt->execute([$uid, $catalogId]);
    $reference = $stmt->fetchColumn();
    if (!is_string($reference)) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_out(['error' => 'exchange_image_no_drive'], 409);
    }
    return $reference;
}

/**
 * 交換・募集の画像は複製を持たない。持ち主の Google Drive のファイル参照（drive:ID）だけを保存し、
 * 閲覧のたびに中継する。読めないときは null。
 */
function load_trade_image(mixed $value, int $ownerId): ?string {
    if (!is_string($value) || !str_starts_with($value, 'drive:')) return null;
    require_once __DIR__ . '/drive-lib.php';
    // Drive の応答を待つ間、同じ利用者の他の画像の取得を止めない
    if (session_status() === PHP_SESSION_ACTIVE) session_write_close();
    $id = substr($value, 6);
    try {
        drive_check_image($id, $ownerId); // 持ち主のファイルで、ゴミ箱に入っていないこと
        [$status, $data] = drive_request($ownerId, PHOTO_DRIVE_FILES . '/' . rawurlencode($id) . '?alt=media', [], null, PHOTO_DRIVE_MAX_IMAGE);
    } catch (PhotoDriveError $error) {
        return null;
    }
    $mime = $status === 200 ? (@getimagesizefromstring($data)['mime'] ?? '') : '';
    return in_array($mime, ['image/jpeg', 'image/png', 'image/webp'], true) ? $data : null;
}

function trade_image_content_type(string $bytes): string {
    return @getimagesizefromstring($bytes)['mime'] ?? 'image/webp';
}

const TRADE_IMAGE_LIMIT = 50;

function trade_image_usage(PDO $pdo, int $uid, string $today): int {
    $count = $pdo->prepare('SELECT
        (SELECT COUNT(*) FROM trade_exchange_images image
         JOIN trade_exchanges ex ON ex.token = image.exchange_token
         WHERE image.sender_id = ? AND image.webp IS NOT NULL
           AND (ex.completed_at IS NOT NULL OR (ex.expires_at >= ? AND EXISTS (
               SELECT 1 FROM trade_listings l WHERE l.token = ex.listing_token AND l.revision = ex.listing_revision
                 AND (l.live_date IS NULL OR l.live_date >= ?)))))
        + (SELECT COUNT(*) FROM trade_listing_images image
           JOIN trade_listings listing ON listing.token = image.listing_token
           WHERE image.owner_id = ? AND (listing.live_date IS NULL OR listing.live_date >= ?))');
    $count->execute([$uid, time(), $today, $uid, $today]);
    return (int)$count->fetchColumn();
}

function enforce_trade_image_limit(PDO $pdo, int $uid, string $today): void {
    $pdo->prepare('DELETE FROM trade_exchange_images WHERE sender_id = ? AND exchange_token IN (
        SELECT token FROM trade_exchanges WHERE completed_at IS NULL AND expires_at < ?)')
        ->execute([$uid, time()]);
    $pdo->prepare('DELETE FROM trade_listing_images WHERE owner_id = ? AND listing_token NOT IN (
        SELECT token FROM trade_listings WHERE user_id = ? AND (live_date IS NULL OR live_date >= ?))')
        ->execute([$uid, $uid, $today]);
    if (trade_image_usage($pdo, $uid, $today) >= TRADE_IMAGE_LIMIT) {
        $pdo->rollBack();
        json_out(['error' => 'exchange_image_limit'], 409);
    }
}

function share_exchange_image(PDO $pdo, int $uid, array $body, string $today): never {
    $token = exchange_token($body['exchange'] ?? null);
    $catalogId = trade_image_catalog_id($body['catalog_id'] ?? null);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $row = exchange_row($pdo, $token, true);
    if (!$row || $row['completed_at'] !== null || !pending_exchange_available($pdo, $row, $today, true)) {
        $pdo->rollBack();
        json_out(['error' => 'exchange_unavailable'], 404);
    }
    $owner = (int)$row['owner_id'] === $uid;
    if (!$owner && $row['partner_id'] !== null && (int)$row['partner_id'] !== $uid) {
        $pdo->rollBack();
        json_out(['error' => 'exchange_unavailable'], 404);
    }
    $offer = public_exchange($row, $uid)['give'];
    if (!in_array($catalogId, array_map('intval', array_column($offer, 'catalog_id')), true)) {
        $pdo->rollBack();
        json_out(['error' => 'trade_stock'], 409);
    }
    $reference = trade_drive_source($pdo, $uid, $catalogId);

    $existing = $pdo->prepare('SELECT 1 FROM trade_exchange_images WHERE exchange_token = ? AND sender_id = ? AND catalog_id = ?');
    $existing->execute([$token, $uid, $catalogId]);
    if (!$existing->fetchColumn()) {
        enforce_trade_image_limit($pdo, $uid, $today);
        $pdo->prepare('INSERT INTO trade_exchange_images (exchange_token, sender_id, catalog_id, webp) VALUES (?, ?, ?, ?)')
            ->execute([$token, $uid, $catalogId, $reference]);
    } else {
        $pdo->prepare('UPDATE trade_exchange_images SET webp = ? WHERE exchange_token = ? AND sender_id = ? AND catalog_id = ?')
            ->execute([$reference, $token, $uid, $catalogId]);
    }
    if (!$owner && $row['partner_id'] === null) {
        $pdo->prepare('UPDATE trade_exchanges SET partner_id = ? WHERE token = ?')->execute([$uid, $token]);
    }
    $pdo->commit();
    json_out(['ok' => true]);
}

function exchange_image_recipient(PDO $pdo, int $uid, string $token, bool $lock = false): int {
    $row = exchange_row($pdo, $token, $lock);
    if (!$row || $row['completed_at'] === null || !in_array($uid, [(int)$row['owner_id'], (int)$row['partner_id']], true)) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_out(['error' => 'exchange_unavailable'], 404);
    }
    return (int)$row['owner_id'] === $uid ? (int)$row['partner_id'] : (int)$row['owner_id'];
}

function download_exchange_image(PDO $pdo, int $uid): never {
    $token = exchange_token($_GET['exchange'] ?? null);
    $catalogId = trade_image_catalog_id($_GET['catalog_id'] ?? null);
    $sender = exchange_image_recipient($pdo, $uid, $token);
    $stmt = $pdo->prepare('SELECT webp FROM trade_exchange_images
        WHERE exchange_token = ? AND sender_id = ? AND catalog_id = ? AND saved_at IS NULL');
    $stmt->execute([$token, $sender, $catalogId]);
    $stored = $stmt->fetchColumn();
    if ($stored === false) json_out(['error' => 'not_found'], 404);
    $bytes = load_trade_image($stored, $sender);
    if (!is_string($bytes)) json_out(['error' => 'sender_image_unavailable'], 404);
    header('Content-Type: ' . trade_image_content_type($bytes));
    header('X-Content-Type-Options: nosniff');
    echo $bytes;
    exit;
}

function exchange_image_save_status(PDO $pdo, string $token, int $sender, int $catalogId): array {
    $stmt = $pdo->prepare('SELECT saved_at FROM trade_exchange_images WHERE exchange_token = ? AND sender_id = ? AND catalog_id = ?');
    $stmt->execute([$token, $sender, $catalogId]);
    $image = $stmt->fetch();
    if (!$image) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_out(['error' => 'not_found'], 404);
    }
    return $image;
}

function reserve_exchange_image(PDO $pdo, int $uid, array $body): never {
    $token = exchange_token($body['exchange'] ?? null);
    $catalogId = trade_image_catalog_id($body['catalog_id'] ?? null);
    $sender = exchange_image_recipient($pdo, $uid, $token);
    if (exchange_image_save_status($pdo, $token, $sender, $catalogId)['saved_at'] !== null) {
        json_out(['saved' => true]);
    }
    $existing = $pdo->prepare('SELECT drive_file_id FROM trade_exchange_image_uploads
        WHERE exchange_token = ? AND recipient_id = ? AND catalog_id = ?');
    $key = [$token, $uid, $catalogId];
    $existing->execute($key);
    $reserved = $existing->fetchColumn();
    if (is_string($reserved)) json_out(['id' => $reserved]);

    require_once __DIR__ . '/drive-lib.php';
    try {
        [$status, $data] = drive_request($uid, PHOTO_DRIVE_FILES . '/generateIds?count=1&space=drive');
        $id = json_decode($data, true)['ids'][0] ?? null;
        if ($status !== 200 || !drive_file_id($id)) throw new PhotoDriveError('drive_unavailable', 503);
    } catch (PhotoDriveError $error) {
        json_out(['error' => $error->getMessage()], $error->getCode());
    }

    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    exchange_image_recipient($pdo, $uid, $token, true);
    if (exchange_image_save_status($pdo, $token, $sender, $catalogId)['saved_at'] !== null) {
        $pdo->commit();
        json_out(['saved' => true]);
    }
    $existing->execute($key);
    $reserved = $existing->fetchColumn();
    if (!is_string($reserved)) {
        $pdo->prepare('INSERT INTO trade_exchange_image_uploads (exchange_token, recipient_id, catalog_id, drive_file_id)
            VALUES (?, ?, ?, ?)')->execute([...$key, $id]);
        $reserved = $id;
    }
    $pdo->commit();
    json_out(['id' => $reserved]);
}

function save_exchange_image(PDO $pdo, int $uid, array $body): never {
    $token = exchange_token($body['exchange'] ?? null);
    $catalogId = trade_image_catalog_id($body['catalog_id'] ?? null);
    $sender = exchange_image_recipient($pdo, $uid, $token);
    if (exchange_image_save_status($pdo, $token, $sender, $catalogId)['saved_at'] !== null) {
        json_out(['ok' => true]);
    }
    $file = $body['drive_file_id'] ?? null;
    require_once __DIR__ . '/drive-lib.php';
    if ($file !== null && !drive_file_id($file)) json_out(['error' => 'invalid_drive_image'], 400);
    $reference = $file === null ? null : require_drive_image($file, $uid);

    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    exchange_image_recipient($pdo, $uid, $token, true);
    $image = exchange_image_save_status($pdo, $token, $sender, $catalogId);
    if ($image['saved_at'] === null) {
        $holding = $pdo->prepare('SELECT id, vault_image_id FROM holdings WHERE user_id = ? AND catalog_id = ?
            ORDER BY CASE WHEN vault_image_id IS NULL THEN 1 ELSE 0 END, id LIMIT 1');
        $holding->execute([$uid, $catalogId]);
        $target = $holding->fetch();
        $labels = catalog_details([$catalogId]);
        $personalImage = isset($labels[$catalogId]) ? personal_pose_image($pdo, $uid, $labels[$catalogId]) : null;
        if (!$target || ($target['vault_image_id'] === null && !$personalImage && $reference === null)) {
            $pdo->rollBack();
            json_out(['error' => 'exchange_image_requires_holdings'], 409);
        }
        if ($target['vault_image_id'] === null && !$personalImage) {
            $pdo->prepare('UPDATE holdings SET vault_image_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
                ->execute([$reference, $target['id'], $uid]);
        }
        $pdo->prepare('UPDATE trade_exchange_images SET saved_at = ? WHERE exchange_token = ? AND sender_id = ? AND catalog_id = ?')
            ->execute([time(), $token, $sender, $catalogId]);
    }
    $pdo->prepare('DELETE FROM trade_exchange_image_uploads WHERE exchange_token = ? AND recipient_id = ? AND catalog_id = ?')
        ->execute([$token, $uid, $catalogId]);
    $pending = $pdo->prepare('SELECT 1 FROM trade_exchange_images WHERE exchange_token = ? AND saved_at IS NULL LIMIT 1');
    $pending->execute([$token]);
    if (!$pending->fetchColumn()) {
        $pdo->prepare('UPDATE trade_exchange_images SET webp = NULL WHERE exchange_token = ?')->execute([$token]);
    }
    $pdo->commit();
    json_out(['ok' => true]);
}
