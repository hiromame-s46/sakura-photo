<?php
declare(strict_types=1);

function csv_catalog_key(array $columns): string {
    return json_encode($columns, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
}

/** Read the UTF-8 CSV exported by the collection, including the older per-record format. */
function read_collection_backup(PDO $pdo, $csv): array {
    if (!is_string($csv) || !mb_check_encoding($csv, 'UTF-8')) json_out(['error' => 'invalid_collection_csv'], 400);
    $stream = fopen('php://memory', 'r+');
    fwrite($stream, preg_replace('/^\xEF\xBB\xBF/', '', $csv));
    rewind($stream);
    $header = fgetcsv($stream, 0, ',', '"', '');
    $legacyHeader = ['メンバー', '種別', 'ポーズ', '枚数'];
    $includesPersonal = $header === [...$legacyHeader, '登録区分'];
    if (!$includesPersonal && $header !== $legacyHeader) {
        json_out(['error' => 'invalid_collection_csv'], 400);
    }

    $catalog = [];
    $query = catalog_db()->query(
        'SELECT c.id, m.name AS member_name, k.name AS kind_name, c.pose FROM photos_catalog c
         JOIN photos_members m ON m.id = c.member_id JOIN photos_kinds k ON k.id = c.kind_id'
    );
    foreach ($query as $photo) {
        $key = csv_catalog_key([$photo['member_name'], $photo['kind_name'], $photo['pose']]);
        $catalog[$key] = array_key_exists($key, $catalog) ? null : $photo;
    }
    $line = 1;
    $photos = [];
    while (($row = fgetcsv($stream, 0, ',', '"', '')) !== false) {
        $line++;
        if ($row === [null]) continue;
        if (count($row) !== count($header) || ($includesPersonal && !in_array($row[4], ['カタログ', '手入力'], true))) {
            json_out(['error' => 'invalid_collection_csv', 'line' => $line], 400);
        }
        $names = array_map(
            fn(string $name) => preg_match("/^'[=+@\-\r\n\t＝＋＠－]/u", $name) ? substr($name, 1) : $name,
            array_slice($row, 0, 3)
        );
        $personal = $includesPersonal && $row[4] === '手入力';
        $photo = $personal ? personal_labels(array_combine(['member_name', 'kind_name', 'pose'], $names)) + ['personal' => true]
            : ($catalog[csv_catalog_key($names)] ?? null);
        $quantity = filter_var($row[3], FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 1000000]]);
        if (!$photo || !$quantity) json_out(['error' => 'invalid_collection_csv', 'line' => $line], 400);
        $cid = $personal ? csv_catalog_key([$photo['member_name'], $photo['kind_name'], $photo['pose']]) : (int)$photo['id'];
        if (!isset($photos[$cid])) $photos[$cid] = $photo + ['quantity' => 0];
        $photos[$cid]['quantity'] += $quantity;
        if ($photos[$cid]['quantity'] > 1000000) json_out(['error' => 'invalid_collection_csv', 'line' => $line], 400);
    }
    fclose($stream);
    if (!$photos) json_out(['error' => 'empty_collection_csv'], 400);
    return $photos;
}

function collection_restore_plan(PDO $pdo, int $uid, array $photos): array {
    $query = $pdo->prepare('SELECT catalog_id, SUM(quantity) AS total FROM holdings WHERE user_id = ? GROUP BY catalog_id');
    $query->execute([$uid]);
    $current = array_column($query->fetchAll(), 'total', 'catalog_id');
    $items = [];
    $personal = [];
    foreach (personal_holdings($pdo, $uid) as $row) {
        $key = csv_catalog_key([$row['member_name'], $row['kind_name'], $row['pose']]);
        $current[$key] = ($current[$key] ?? 0) + (int)$row['quantity'];
    }
    $sample = [];
    foreach ($photos as $cid => $photo) {
        $increase = $photo['quantity'] - (int)($current[$cid] ?? 0);
        if ($increase <= 0) continue;
        if (!empty($photo['personal'])) $personal[] = array_replace($photo, ['quantity' => $increase]);
        else $items[] = ['catalog_id' => $cid, 'quantity' => $increase];
        if (count($sample) < 6) {
            $sample[] = ['member_name' => $photo['member_name'], 'kind_name' => $photo['kind_name'],
                'pose' => $photo['pose'], 'quantity' => $increase];
        }
    }
    return [$items, [
        'types' => count($items) + count($personal),
        'quantity' => array_sum(array_column([...$items, ...$personal], 'quantity')),
        'sample' => $sample,
    ], $personal];
}
