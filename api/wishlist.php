<?php
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
require __DIR__ . '/holdings-write.php';

$uid = require_user_id();
$pdo = db();
if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    // カタログは共有 MySQL 側にあるため、ウィッシュリスト行（SQLite）とカタログ詳細を分けて取得し PHP で結合する
    $stmt = $pdo->prepare('SELECT catalog_id, quantity FROM wishlist WHERE user_id = ?');
    $stmt->execute([$uid]);
    $rows = $stmt->fetchAll();
    $details = catalog_details(array_column($rows, 'catalog_id'));
    $items = [];
    foreach ($rows as $row) {
        $detail = $details[(int)$row['catalog_id']] ?? null;
        if ($detail === null) continue; // 旧 JOIN と同じく、カタログに無い行は出さない
        $items[] = [
            'catalog_id' => (int)$row['catalog_id'], 'quantity' => (int)$row['quantity'],
            'member_name' => $detail['member_name'], 'kind_name' => $detail['kind_name'], 'pose' => $detail['pose'],
            '_sort' => [(int)$detail['member_id'], (int)$detail['kind_id'], (int)$row['catalog_id']],
        ];
    }
    usort($items, fn($a, $b) => $a['_sort'] <=> $b['_sort']);
    foreach ($items as &$item) unset($item['_sort']);
    unset($item);
    json_out_revalidate(['items' => $items]);
}
$body = json_post(4096);
$id = collection_int($body['catalog_id'] ?? null, 1, 2147483647);
$quantity = collection_int($body['quantity'] ?? null, 0, 99);
if ($quantity === 0) {
    $pdo->prepare('DELETE FROM wishlist WHERE user_id = ? AND catalog_id = ?')->execute([$uid, $id]);
} else {
    $catalog = catalog_db()->prepare('SELECT id FROM photos_catalog WHERE id = ?');
    $catalog->execute([$id]);
    if (!$catalog->fetchColumn()) json_out(['error' => 'invalid_holding'], 400);
    $sql = 'INSERT INTO wishlist (user_id, catalog_id, quantity) VALUES (?, ?, ?)';
    $sql .= $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? ' ON DUPLICATE KEY UPDATE quantity = ?'
        : ' ON CONFLICT (user_id, catalog_id) DO UPDATE SET quantity = ?';
    $pdo->prepare($sql)->execute([$uid, $id, $quantity, $quantity]);
}
json_out(['ok' => true]);
