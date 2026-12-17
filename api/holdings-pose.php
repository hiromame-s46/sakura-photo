<?php
declare(strict_types=1);

/** Set the quantity for a pose across both old split records and manual records. */
function update_pose_quantity(PDO $pdo, int $uid, array $body): never {
    $labels = personal_labels($body);
    $expected = collection_int($body['expected_quantity'] ?? null, 0, 2147483647);
    $next = collection_int($body['quantity'] ?? null, 0, 2147483647);

    $ids = catalog_pose_ids($labels);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $rows = [];
    if ($ids) {
        $where = implode(', ', array_fill(0, count($ids), '?'));
        $stmt = $pdo->prepare("SELECT id, quantity, vault_image_id FROM holdings WHERE user_id = ? AND catalog_id IN ($where) ORDER BY id");
        $stmt->execute([$uid, ...$ids]);
        foreach ($stmt->fetchAll() as $row) $rows[] = $row + ['table' => 'holdings'];
    }
    try {
        $stmt = $pdo->prepare('SELECT id, quantity, vault_image_id FROM personal_holdings
            WHERE user_id = ? AND member_name = ? AND kind_name = ? AND pose = ? ORDER BY id');
        $stmt->execute([$uid, ...array_values($labels)]);
        foreach ($stmt->fetchAll() as $row) $rows[] = $row + ['table' => 'personal_holdings'];
    } catch (PDOException $error) {
        if (!personal_table_missing($error)) throw $error;
    }
    $total = array_sum(array_column($rows, 'quantity'));
    if ($total !== $next && (!$rows || $total !== $expected)) {
        $pdo->rollBack();
        json_out(['error' => 'quantity_changed', 'quantity' => $total], 409);
    }

    // Decrease records without images first, preserving the first representative image.
    $rows = [...array_filter($rows, static fn($row) => $row['vault_image_id'] === null),
        ...array_reverse(array_values(array_filter($rows, static fn($row) => $row['vault_image_id'] !== null)))];
    $remaining = max(0, $total - $next);
    $increase = max(0, $next - $total);
    $result = [];
    foreach ($rows as $row) {
        $table = $row['table'];
        $qty = (int)$row['quantity'];
        $take = min($remaining, $qty);
        $remaining -= $take;
        $quantity = $qty - $take + $increase;
        $increase = 0;
        if ($quantity !== $qty) {
            if ($quantity === 0) {
                $pdo->prepare("DELETE FROM $table WHERE user_id = ? AND id = ?")->execute([$uid, $row['id']]);
            } else {
                $pdo->prepare("UPDATE $table SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND id = ?")
                    ->execute([$quantity, $uid, $row['id']]);
            }
        }
        if ($quantity > 0) $result[] = [
            'id' => $table === 'holdings' ? (int)$row['id'] : 'personal:' . $row['id'],
            'quantity' => $quantity,
        ];
    }
    $pdo->commit();
    json_out(['ok' => true, 'holdings' => $result]);
}
