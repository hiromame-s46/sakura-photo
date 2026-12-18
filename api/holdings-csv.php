<?php
declare(strict_types=1);

const COLLECTION_CSV_HEADER = ['メンバー', '種別', 'ポーズ', '枚数', '登録区分', '取得日'];

/** 所持の一覧（カタログ行は会員・衣装・カタログ順、手入力はその後ろ）。一覧表示・CSV・Drive のバックアップで共用 */
function collection_list(PDO $pdo, int $uid): array {
    ensure_holding_dates($pdo);
    // カタログは共有 MySQL 側にあるため、所持行（SQLite）とカタログ詳細を分けて取得し PHP で結合する
    $s = $pdo->prepare('SELECT id, catalog_id, quantity, vault_image_id, acquired_on FROM holdings WHERE user_id = :u');
    $s->execute([':u' => $uid]);
    $rows = $s->fetchAll();
    $details = catalog_details(array_column($rows, 'catalog_id'));
    $holdings = [];
    foreach ($rows as $row) {
        $detail = $details[(int)$row['catalog_id']] ?? null;
        if ($detail === null) continue; // 旧 JOIN と同じく、カタログに無い行は出さない
        $holdings[] = [
            'id' => (int)$row['id'], 'catalog_id' => (int)$row['catalog_id'],
            'quantity' => (int)$row['quantity'], 'vault_image_id' => $row['vault_image_id'],
            'acquired_on' => $row['acquired_on'],
            'member_name' => $detail['member_name'], 'kind_name' => $detail['kind_name'], 'pose' => $detail['pose'],
            '_sort' => [(int)$detail['member_id'], (int)$detail['kind_id'], (int)$row['catalog_id']],
        ];
    }
    usort($holdings, fn($a, $b) => $a['_sort'] <=> $b['_sort']);
    foreach ($holdings as &$h) unset($h['_sort']);
    unset($h);
    return array_merge($holdings, array_map('public_personal_holding', personal_holdings($pdo, $uid)));
}

function collection_csv_cell(mixed $value): string {
    $text = (string)$value;
    // 表計算ソフトで式として扱われないよう先頭に ' を付ける（復元時に外す）
    if (preg_match("/^[=+@\-\r\n\t＝＋＠－]/u", $text)) $text = "'" . $text;
    return preg_match('/[",\r\n]/', $text) ? '"' . str_replace('"', '""', $text) . '"' : $text;
}

/** 書き出し・自動バックアップ共通の CSV（UTF-8 BOM 付き、1行 = 1件の所持記録） */
function collection_csv(array $holdings): string {
    $lines = [implode(',', COLLECTION_CSV_HEADER)];
    foreach ($holdings as $holding) {
        $lines[] = implode(',', array_map('collection_csv_cell', [
            $holding['member_name'], $holding['kind_name'], $holding['pose'], (string)$holding['quantity'],
            !empty($holding['personal']) ? '手入力' : 'カタログ', (string)($holding['acquired_on'] ?? ''),
        ]));
    }
    return "\u{FEFF}" . implode("\r\n", $lines) . "\r\n";
}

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
    $includesDates = $header === COLLECTION_CSV_HEADER;
    $includesPersonal = $includesDates || $header === [...$legacyHeader, '登録区分'];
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
        // 取得日は空欄でもよい。表計算ソフトで 2026/1/5 のように書き換わった形も受け付ける
        $date = null;
        if ($includesDates && trim($row[5]) !== '') {
            $date = holding_date($row[5]);
            if ($date === null) json_out(['error' => 'invalid_collection_csv', 'line' => $line], 400);
        }
        $cid = $personal ? csv_catalog_key([$photo['member_name'], $photo['kind_name'], $photo['pose']]) : (int)$photo['id'];
        if (!isset($photos[$cid])) $photos[$cid] = $photo + ['quantity' => 0, 'acquired_on' => null];
        $photos[$cid]['quantity'] += $quantity;
        if ($date !== null && ($photos[$cid]['acquired_on'] === null || $date < $photos[$cid]['acquired_on'])) {
            $photos[$cid]['acquired_on'] = $date;
        }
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
        else $items[] = ['catalog_id' => $cid, 'quantity' => $increase] + (empty($photo['acquired_on']) ? [] : ['acquired_on' => $photo['acquired_on']]);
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
