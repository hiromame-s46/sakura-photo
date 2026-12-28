<?php
declare(strict_types=1);
require_once __DIR__ . '/holdings-write.php';

/** Apply only the cards the listing owner confirms they actually exchanged. */
function settle_trade(PDO $pdo, int $uid, array $body, string $token, int $revision): void {
    $key = $body['operation_id'] ?? null;
    if (!is_string($key) || !preg_match('/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/D', $key)) {
        json_out(['error' => 'invalid_trade'], 400);
    }
    $selections = [
        'give' => trade_items($pdo, $body['give'] ?? []),
        'want' => trade_items($pdo, $body['want'] ?? []),
    ];
    if (!$selections['give'] && !$selections['want']) json_out(['error' => 'trade_items_required'], 400);
    $hash = hash('sha256', json_encode(['settle', $token, $revision, $selections], JSON_THROW_ON_ERROR));

    require_once __DIR__ . '/trade-plans.php';
    ensure_trade_plans_table($pdo);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $receipt = collection_receipt($pdo, $uid, $key);
    if ($receipt) {
        $pdo->rollBack();
        check_collection_receipt($receipt, $hash);
    }
    $sql = 'SELECT payload FROM trade_listings WHERE user_id = ? AND token = ? AND revision = ?';
    if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$uid, $token, $revision]);
    $raw = $stmt->fetchColumn();
    if ($raw === false) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }

    $payload = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
    $committed = plans_commitments_map($pdo, [$uid])[$uid] ?? [];
    check_reserved_stock($pdo, $uid, $selections['give']);
    foreach ($selections as $side => $cards) {
        $spent = array_column($cards, 'quantity', 'catalog_id');
        foreach ($payload[$side] as &$card) {
            $id = $card['catalog_id'];
            $card['quantity'] -= $spent[$id] ?? 0;
            if (isset($spent[$id]) && $card['quantity'] < (int)($committed[$side][$id] ?? 0)) {
                $pdo->rollBack();
                json_out(['error' => 'trade_settlement_quantity'], 409);
            }
            unset($spent[$id]);
        }
        unset($card);
        if ($spent) {
            $pdo->rollBack();
            json_out(['error' => 'trade_settlement_quantity'], 409);
        }
        $payload[$side] = array_values(array_filter($payload[$side], fn($card) => $card['quantity'] > 0));
    }

    remove_trade_holdings($pdo, $uid, $selections['give']);
    apply_collection_items($pdo, $uid, $selections['want']);

    if (!$payload['give'] && !$payload['want']) {
        $pdo->prepare('DELETE FROM trade_listings WHERE user_id = ?')->execute([$uid]);
    } else {
        $pdo->prepare('UPDATE trade_listings SET payload = ?, revision = revision + 1, updated_at = ? WHERE user_id = ?')
            ->execute([json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), time(), $uid]);
    }
    $remainingIds = array_column($payload['give'], 'catalog_id');
    $prune = 'DELETE FROM trade_listing_images WHERE listing_token = ?';
    if ($remainingIds) $prune .= ' AND catalog_id NOT IN (' . implode(', ', array_fill(0, count($remainingIds), '?')) . ')';
    $pdo->prepare($prune)->execute([$token, ...$remainingIds]);
    $count = count($selections['give']) + count($selections['want']);
    $pdo->prepare('INSERT INTO holdings_receipts (user_id, operation_id, payload_hash, item_count) VALUES (?, ?, ?, ?)')
        ->execute([$uid, $key, $hash, $count]);
    $pdo->commit();
    json_out(['ok' => true, 'added' => $count]);
}

/** Remove outgoing copies inside the caller’s collection transaction. */
function remove_trade_holdings(PDO $pdo, int $uid, array $cards): void {
    $find = $pdo->prepare('SELECT id, quantity FROM holdings WHERE user_id = ? AND catalog_id = ?
        ORDER BY CASE WHEN vault_image_id IS NULL THEN 0 ELSE 1 END, id');
    $update = $pdo->prepare('UPDATE holdings SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?');
    $delete = $pdo->prepare('DELETE FROM holdings WHERE id = ? AND user_id = ?');
    foreach ($cards as $card) {
        $remaining = $card['quantity'];
        $find->execute([$uid, $card['catalog_id']]);
        foreach ($find->fetchAll() as $row) {
            $take = min($remaining, (int)$row['quantity']);
            if ($take === (int)$row['quantity']) $delete->execute([$row['id'], $uid]);
            else $update->execute([(int)$row['quantity'] - $take, $row['id'], $uid]);
            $remaining -= $take;
            if ($remaining === 0) break;
        }
        if ($remaining > 0) {
            $pdo->rollBack();
            json_out(['error' => 'trade_stock', 'catalog_id' => $card['catalog_id']], 409);
        }
    }
}
