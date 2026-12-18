<?php
declare(strict_types=1);

function personal_labels(array $photo): array {
    $labels = [];
    foreach (['member_name' => 80, 'kind_name' => 160, 'pose' => 32] as $field => $limit) {
        $value = $photo[$field] ?? null;
        if (!is_string($value)) json_out(['error' => 'invalid_holding'], 400);
        $value = trim($value);
        if ($value === '' || mb_strlen($value) > $limit || preg_match('/[\x00-\x1F\x7F]/', $value)) {
            json_out(['error' => 'invalid_holding'], 400);
        }
        $labels[$field] = $value;
    }
    return $labels;
}

function holding_uuid(mixed $value): bool {
    return is_string($value) && (bool)preg_match('/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/D', $value);
}

function personal_table_missing(PDOException $error): bool {
    return $error->getCode() === '42S02' || str_contains($error->getMessage(), 'no such table: personal_holdings');
}

function personal_holdings(PDO $pdo, int $uid): array {
    try {
        ensure_holding_dates($pdo);
        $stmt = $pdo->prepare('SELECT id, member_name, kind_name, pose, quantity, vault_image_id, acquired_on
            FROM personal_holdings WHERE user_id = ? ORDER BY member_name, kind_name, pose, id');
        $stmt->execute([$uid]);
        return $stmt->fetchAll();
    } catch (PDOException $error) {
        if (!personal_table_missing($error)) throw $error;
        return [];
    }
}

function public_personal_holding(array $row): array {
    $row['id'] = 'personal:' . $row['id'];
    return $row + ['catalog_id' => null, 'personal' => true];
}

function owns_personal_image(PDO $pdo, int $uid, string $reference): bool {
    try {
        $stmt = $pdo->prepare('SELECT 1 FROM personal_holdings WHERE user_id = ? AND vault_image_id = ? LIMIT 1');
        $stmt->execute([$uid, $reference]);
        return (bool)$stmt->fetchColumn();
    } catch (PDOException $error) {
        if (!personal_table_missing($error)) throw $error;
        return false;
    }
}

function mutable_holding(mixed $value): array {
    if (is_string($value) && str_starts_with($value, 'personal:') && holding_uuid(substr($value, 9))) {
        return ['personal_holdings', substr($value, 9)];
    }
    return ['holdings', collection_int($value, 1, PHP_INT_MAX)];
}

function catalog_pose_ids(array $labels): array {
    $stmt = catalog_db()->prepare('SELECT c.id FROM photos_catalog c
        JOIN photos_members m ON m.id = c.member_id JOIN photos_kinds k ON k.id = c.kind_id
        WHERE m.name = ? AND k.name = ? AND c.pose = ?');
    $stmt->execute([$labels['member_name'], $labels['kind_name'], $labels['pose']]);
    return $stmt->fetchAll(PDO::FETCH_COLUMN);
}

function catalog_pose_has_image(PDO $pdo, int $uid, array $labels): bool {
    $ids = catalog_pose_ids($labels);
    if (!$ids) return false;
    $placeholders = implode(', ', array_fill(0, count($ids), '?'));
    $stmt = $pdo->prepare("SELECT 1 FROM holdings WHERE user_id = ? AND vault_image_id IS NOT NULL
        AND catalog_id IN ($placeholders) LIMIT 1");
    $stmt->execute([$uid, ...$ids]);
    return (bool)$stmt->fetchColumn();
}

function personal_pose_image(PDO $pdo, int $uid, array $labels): ?array {
    try {
        $stmt = $pdo->prepare('SELECT id, vault_image_id FROM personal_holdings
            WHERE user_id = ? AND member_name = ? AND kind_name = ? AND pose = ?
              AND vault_image_id IS NOT NULL ORDER BY id LIMIT 1');
        $stmt->execute([$uid, $labels['member_name'], $labels['kind_name'], $labels['pose']]);
        return $stmt->fetch() ?: null;
    } catch (PDOException $error) {
        if (!personal_table_missing($error)) throw $error;
        return null;
    }
}

function insert_personal_holding(PDO $pdo, int $uid, string $id, array $labels, int $qty, ?string $image, bool $imagePending = false, ?string $acquiredOn = null): void {
    try {
        ensure_holding_dates($pdo);
        $existing = $image === null && !$imagePending ? null : personal_pose_image($pdo, $uid, $labels);
        if ($existing) {
            $stmt = $pdo->prepare('UPDATE personal_holdings SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP
                WHERE user_id = ? AND id = ?');
            $stmt->execute([$qty, $uid, $existing['id']]);
            return;
        }
        if ($image !== null && catalog_pose_has_image($pdo, $uid, $labels)) $image = null;
        $stmt = $pdo->prepare('INSERT INTO personal_holdings (user_id, id, member_name, kind_name, pose, quantity, vault_image_id, acquired_on)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        $stmt->execute([$uid, $id, $labels['member_name'], $labels['kind_name'], $labels['pose'], $qty, $image, $acquiredOn ?? holding_today()]);
    } catch (PDOException $error) {
        if (!personal_table_missing($error)) throw $error;
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_out(['error' => 'personal_catalog_unavailable'], 503);
    }
}

// Attach an image whose quantity was saved first. Keep an existing pose image
// unless the user chose replacement, which swaps only the expected old image.
function attach_pending_image(PDO $pdo, int $uid, array $labels, ?int $catalogId, ?string $personalId, string $image, ?string $old): bool {
    if ($old !== null) {
        replace_pose_image($pdo, $uid, $labels, $old, $image, 0, $catalogId);
        return true;
    }
    if (personal_pose_image($pdo, $uid, $labels) || catalog_pose_has_image($pdo, $uid, $labels)) return false;
    if ($catalogId !== null) {
        $find = $pdo->prepare('SELECT id FROM holdings WHERE user_id = ? AND catalog_id = ? AND vault_image_id IS NULL ORDER BY id LIMIT 1');
        $find->execute([$uid, $catalogId]);
        $target = $find->fetchColumn();
        $find->closeCursor();
        if ($target === false) return false;
        $update = $pdo->prepare('UPDATE holdings SET vault_image_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND vault_image_id IS NULL');
        $update->execute([$image, $target, $uid]);
    } else {
        $update = $pdo->prepare('UPDATE personal_holdings SET vault_image_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND vault_image_id IS NULL');
        $update->execute([$image, $personalId, $uid]);
    }
    return $update->rowCount() === 1;
}
