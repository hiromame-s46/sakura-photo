<?php
declare(strict_types=1);

function collection_int($value, int $min, int $max): int {
    $number = is_int($value) || is_string($value)
        ? filter_var($value, FILTER_VALIDATE_INT, ['options' => ['min_range' => $min, 'max_range' => $max]])
        : false;
    if ($number === false) json_out(['error' => 'invalid_holding'], 400);
    return $number;
}

/** Serialize collection writes for this account inside a transaction. */
function lock_collection(PDO $pdo, int $uid): void {
    $sql = "INSERT INTO holdings_receipts (user_id, operation_id, payload_hash) VALUES (?, 'lock', '')";
    $sql .= $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? ' ON DUPLICATE KEY UPDATE operation_id = operation_id'
        : ' ON CONFLICT (user_id, operation_id) DO NOTHING';
    $pdo->prepare($sql)->execute([$uid]);
}

function collection_receipt(PDO $pdo, int $uid, ?string $key): ?array {
    if ($key === null) return null;
    $stmt = $pdo->prepare('SELECT payload_hash, item_count FROM holdings_receipts WHERE user_id = ? AND operation_id = ?');
    $stmt->execute([$uid, $key]);
    return $stmt->fetch() ?: null;
}

function check_collection_receipt(array $receipt, string $fingerprint): void {
    if ($receipt['payload_hash'] === 'cancelled') json_out(['error' => 'upload_cancelled'], 409);
    if (!hash_equals($receipt['payload_hash'], $fingerprint)) {
        json_out(['error' => 'collection_batch_changed'], 409);
    }
    json_out(['ok' => true, 'added' => (int)$receipt['item_count']]);
}

// The previous Drive ID is a compare-and-swap guard. Only replace a matching
// pose owned by this account, under the same lock as the quantity and receipt.
function replacement_file(array $row, ?string $new): ?string {
    $old = $row['replace_drive_file_id'] ?? null;
    if ($old === null) return null;
    if (!$new || !is_string($old) || !preg_match('/^[A-Za-z0-9_-]{1,58}$/D', $old) || $old === $new) {
        json_out(['error' => 'invalid_drive_image'], 400);
    }
    return $old;
}

// Return true if the image row also received the quantity. Cross-table additions keep their original type.
function replace_pose_image(PDO $pdo, int $uid, array $labels, string $old, string $new, int $qty, ?int $catalogId): bool {
    $ids = $catalogId === null ? catalog_pose_ids($labels) : [$catalogId];
    if ($ids) {
        $marks = implode(',', array_fill(0, count($ids), '?'));
        $stmt = $pdo->prepare("UPDATE holdings SET vault_image_id = ?, quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP
            WHERE user_id = ? AND vault_image_id = ? AND catalog_id IN ($marks)");
        $stmt->execute([$new, $catalogId === null ? 0 : $qty, $uid, 'drive:' . $old, ...$ids]);
        if ($stmt->rowCount() === 1) return $catalogId !== null;
    }
    $personal = personal_pose_image($pdo, $uid, $labels);
    if ($personal && $personal['vault_image_id'] === 'drive:' . $old) {
        $stmt = $pdo->prepare('UPDATE personal_holdings SET vault_image_id = ?, quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP
            WHERE user_id = ? AND id = ? AND vault_image_id = ?');
        $stmt->execute([$new, $catalogId === null ? $qty : 0, $uid, $personal['id'], 'drive:' . $old]);
        if ($stmt->rowCount() === 1) return $catalogId === null;
    }
    $pdo->rollBack();
    json_out(['error' => 'image_changed'], 409);
}

function collection_items(PDO $pdo, $input): array {
    if (!is_array($input) || !$input || count($input) > 20000) json_out(['error' => 'invalid_holding'], 400);
    $items = [];
    foreach ($input as $item) {
        if (!is_array($item)) json_out(['error' => 'invalid_holding'], 400);
        if (!empty($item['vault_image_id'])) json_out(['error' => 'drive_required'], 403);
        $file = $item['drive_file_id'] ?? null;
        if ($file !== null && (!is_string($file) || !preg_match('/^[A-Za-z0-9_-]{1,58}$/D', $file))) {
            json_out(['error' => 'invalid_drive_image'], 400);
        }
        $old = replacement_file($item, $file);
        // The image follows in a separate request. Count it toward the row that holds the pose image.
        $pending = ($item['image_pending'] ?? false) === true;
        if ($pending && $file !== null) json_out(['error' => 'invalid_holding'], 400);
        $items[] = [
            'catalog_id' => collection_int($item['catalog_id'] ?? null, 1, 2147483647),
            'quantity' => collection_int($item['quantity'] ?? null, 1, 1000000),
            'drive_file_id' => $file,
        ] + ($old === null ? [] : ['replace_drive_file_id' => $old]) + ($pending ? ['image_pending' => true] : []);
    }
    foreach (array_chunk(array_unique(array_column($items, 'catalog_id')), 500) as $chunk) {
        $placeholders = implode(', ', array_fill(0, count($chunk), '?'));
        $stmt = catalog_db()->prepare("SELECT COUNT(*) FROM photos_catalog WHERE id IN ($placeholders)");
        $stmt->execute(array_values($chunk));
        if ((int)$stmt->fetchColumn() !== count($chunk)) json_out(['error' => 'invalid_holding'], 400);
    }
    return $items;
}

function apply_collection_items(PDO $pdo, int $uid, array $items, array $driveRefs = []): void {
    ensure_holding_dates($pdo);
    $today = holding_today();
    $findNull = $pdo->prepare('SELECT id FROM holdings WHERE user_id = ? AND catalog_id = ? AND vault_image_id IS NULL ORDER BY id LIMIT 1');
    $findImg = $pdo->prepare('SELECT id, vault_image_id FROM holdings WHERE user_id = ? AND catalog_id = ? AND vault_image_id IS NOT NULL ORDER BY id');
    // 新しい行の取得日は、復元で日付が分かっていればその日、ほかは今日
    $insert = $pdo->prepare('INSERT INTO holdings (user_id, catalog_id, quantity, vault_image_id, acquired_on) VALUES (?, ?, ?, ?, ?)');
    $increment = $pdo->prepare('UPDATE holdings SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?');
    $withImage = array_filter($items, static fn($item) => isset($item['drive_file_id']));
    $labelsById = $withImage ? catalog_details(array_column($withImage, 'catalog_id')) : [];
    if ($withImage) require_once __DIR__ . '/personal-holdings.php';
    foreach ($items as $item) {
        $cid = $item['catalog_id'];
        $file = $item['drive_file_id'] ?? null;
        if (isset($item['replace_drive_file_id'])) {
            if (replace_pose_image($pdo, $uid, $labelsById[$cid], $item['replace_drive_file_id'],
                $driveRefs[$file], $item['quantity'], $cid)) continue;
            // The image is already attached. Add the quantity via the normal imageless path.
            $file = null;
        }
        if ($file !== null && isset($labelsById[$cid]) && personal_pose_image($pdo, $uid, $labelsById[$cid])) {
            $file = null;
        }
        if (!empty($item['image_pending'])) {
            $findImg->execute([$uid, $cid]);
            $photo = $findImg->fetch();
            $findImg->closeCursor();
            if ($photo) {
                $increment->execute([$item['quantity'], $photo['id'], $uid]);
                continue;
            }
        }
        if ($file === null) {
            $findNull->execute([$uid, $cid]);
            $existing = $findNull->fetchColumn();
            if ($existing !== false) {
                $increment->execute([$item['quantity'], $existing, $uid]);
                continue;
            }
        } else {
            $findImg->execute([$uid, $cid]);
            $photos = $findImg->fetchAll();
            if ($photos) {
                // A repeated image reference remains a no-op for older clients without receipts.
                if (!in_array($driveRefs[$file], array_column($photos, 'vault_image_id'), true)) {
                    $increment->execute([$item['quantity'], $photos[0]['id'], $uid]);
                }
                continue;
            }
        }
        $insert->execute([$uid, $cid, $item['quantity'], $file === null ? null : $driveRefs[$file], $item['acquired_on'] ?? $today]);
    }
}
