<?php
/**
 * 所持データ API（通常DB・平文）
 * GET  /api/holdings.php?action=list
 * POST /api/holdings.php {action:"add", items:[{catalog_id, quantity, drive_file_id?}]}
 * POST /api/holdings.php {action:"update", id, quantity}   … quantity=0 で削除
 * POST /api/holdings.php {action:"delete", id}
 * GET  /api/holdings.php?action=csv                         … 書き出し用 CSV（取得日つき）
 * POST /api/holdings.php {action:"acquired", catalog_id | id, date} … 取得日を変更
 */
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
require __DIR__ . '/drive-lib.php';
require __DIR__ . '/holdings-write.php';
require_once __DIR__ . '/personal-holdings.php';
require_once __DIR__ . '/holdings-csv.php';
$uid = require_user_id();
if (isset($_SERVER['HTTP_X_PHOTOS_ACCOUNT']) && $_SERVER['HTTP_X_PHOTOS_ACCOUNT'] !== (string)$uid) {
    json_out(['error' => 'account_changed'], 409);
}
$pdo = db();
$action = $_GET['action'] ?? '';
$b = [];
if ($_SERVER['REQUEST_METHOD'] === 'POST') { $b = json_post(6 * 1024 * 1024); $action = $b['action'] ?? $action; }

if ($action === 'list') {
    $holdings = collection_list($pdo, $uid);
    foreach ($holdings as &$holding) {
        $ref = (string)$holding['vault_image_id'];
        $holding['drive_file_id'] = str_starts_with($ref, 'drive:') ? substr($ref, 6) : null;
        unset($holding['vault_image_id']);
    }
    unset($holding);
    json_out_revalidate(['holdings' => $holdings]);
}

if ($action === 'csv') {
    $holdings = collection_list($pdo, $uid);
    json_out(['csv' => collection_csv($holdings), 'count' => count($holdings)]);
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') json_out(['error' => 'method_not_allowed'], 405);

// Use the same account lock as registration. A cancellation receipt blocks
// delayed requests and retries, but never reverses a committed registration.
if ($action === 'cancel_upload') {
    $key = $b['operation_id'] ?? null;
    if (!holding_uuid($key)) json_out(['error' => 'invalid_holding'], 400);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $receipt = collection_receipt($pdo, $uid, $key);
    if (!$receipt) {
        $pdo->prepare('INSERT INTO holdings_receipts (user_id, operation_id, payload_hash, item_count) VALUES (?, ?, ?, 0)')
            ->execute([$uid, $key, 'cancelled']);
    }
    $pdo->commit();
    json_out(['ok' => true, 'cancelled' => !$receipt || $receipt['payload_hash'] === 'cancelled']);
}

if ($action === 'detach') {
    [$table, $id] = mutable_holding($b['id'] ?? null);
    $file = $b['drive_file_id'] ?? null;
    if (!is_string($file) || !preg_match('/^[A-Za-z0-9_-]{1,58}$/D', $file)) json_out(['error' => 'invalid_drive_image'], 400);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $update = $pdo->prepare("UPDATE $table SET vault_image_id = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ? AND vault_image_id = ?");
    $update->execute([$id, $uid, 'drive:' . $file]);
    if (!$update->rowCount()) {
        $pdo->rollBack();
        json_out(['error' => 'image_changed'], 409);
    }
    $pdo->commit();
    json_out(['ok' => true]);
}

if ($action === 'attach') {
    [$table, $id] = mutable_holding($b['id'] ?? null);
    $image = $b['drive_file_id'] ?? '';
    if (!is_string($image) || $image === '') json_out(['error' => 'drive_required'], 403);
    $key = $b['operation_id'] ?? null;
    if ($key !== null && !holding_uuid($key)) json_out(['error' => 'invalid_holding'], 400);
    $fingerprint = hash('sha256', json_encode(['attach', $table, $id, $image], JSON_THROW_ON_ERROR));
    if ($key !== null && ($receipt = collection_receipt($pdo, $uid, $key))) check_collection_receipt($receipt, $fingerprint);
    $image = require_drive_image($image, $uid);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    if ($key !== null && ($receipt = collection_receipt($pdo, $uid, $key))) {
        $pdo->rollBack();
        check_collection_receipt($receipt, $fingerprint);
    }
    if ($table === 'personal_holdings') {
        $target = $pdo->prepare('SELECT member_name, kind_name, pose, vault_image_id FROM personal_holdings WHERE user_id = ? AND id = ?');
        $target->execute([$uid, $id]);
        $labels = $target->fetch();
        $other = $labels ? personal_pose_image($pdo, $uid, $labels) : null;
        $conflict = $labels && $labels['vault_image_id'] === null
            && (($other && $other['id'] !== $id) || catalog_pose_has_image($pdo, $uid, $labels));
    } else {
        $other = $pdo->prepare('SELECT 1 FROM holdings sibling JOIN holdings target
            ON sibling.user_id = target.user_id AND sibling.catalog_id = target.catalog_id
            WHERE target.user_id = ? AND target.id = ? AND target.vault_image_id IS NULL AND sibling.id <> target.id
              AND sibling.vault_image_id IS NOT NULL LIMIT 1');
        $other->execute([$uid, $id]);
        $conflict = (bool)$other->fetchColumn();
        if (!$conflict) {
            $target = $pdo->prepare('SELECT catalog_id FROM holdings WHERE user_id = ? AND id = ? AND vault_image_id IS NULL');
            $target->execute([$uid, $id]);
            $catalogId = $target->fetchColumn();
            $labels = $catalogId === false ? [] : catalog_details([(int)$catalogId]);
            $conflict = $labels && personal_pose_image($pdo, $uid, $labels[(int)$catalogId]);
        }
    }
    if ($conflict) {
        $pdo->rollBack();
        json_out(['error' => 'pose_image_exists'], 409);
    }
    $update = $pdo->prepare(
        "UPDATE $table SET vault_image_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ? AND vault_image_id IS NULL"
    );
    $update->execute([$image, $id, $uid]);
    if (!$update->rowCount()) {
        $existing = $pdo->prepare("SELECT vault_image_id FROM $table WHERE id = ? AND user_id = ?");
        $existing->execute([$id, $uid]);
        if ($existing->fetchColumn() !== $image) {
            $pdo->rollBack();
            json_out(['error' => 'holding_changed'], 409);
        }
    }
    if ($key !== null) {
        $pdo->prepare('INSERT INTO holdings_receipts (user_id, operation_id, payload_hash, item_count) VALUES (?, ?, ?, 0)')
            ->execute([$uid, $key, $fingerprint]);
    }
    $pdo->commit();
    json_out(['ok' => true]);
}

// Attach one image after its quantity was saved. An existing pose image wins
// unless the user chose replacement, which swaps only the expected old image.
if ($action === 'attach_pending') {
    $key = $b['operation_id'] ?? null;
    if (!holding_uuid($key)) json_out(['error' => 'invalid_holding'], 400);
    $file = $b['drive_file_id'] ?? null;
    if (!is_string($file) || !preg_match('/^[A-Za-z0-9_-]{1,58}$/D', $file)) json_out(['error' => 'invalid_drive_image'], 400);
    $old = replacement_file($b, $file);
    $catalogId = null;
    $personalId = null;
    if (isset($b['catalog_id'])) {
        $catalogId = collection_int($b['catalog_id'], 1, 2147483647);
        $details = catalog_details([$catalogId])[$catalogId] ?? null;
        if (!$details) json_out(['error' => 'invalid_holding'], 400);
        $labels = ['member_name' => $details['member_name'], 'kind_name' => $details['kind_name'], 'pose' => $details['pose']];
    } else {
        $labels = personal_labels($b);
        $personalId = $b['holding_id'] ?? null;
        if (!holding_uuid($personalId)) json_out(['error' => 'invalid_holding'], 400);
    }
    $fingerprint = hash('sha256', json_encode(['attach_pending', $catalogId, $labels, $personalId, $file, $old], JSON_THROW_ON_ERROR));
    if ($receipt = collection_receipt($pdo, $uid, $key)) check_collection_receipt($receipt, $fingerprint);
    $image = require_drive_image($file, $uid);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    if ($receipt = collection_receipt($pdo, $uid, $key)) {
        $pdo->rollBack();
        check_collection_receipt($receipt, $fingerprint);
    }
    $attached = attach_pending_image($pdo, $uid, $labels, $catalogId, $personalId, $image, $old);
    $pdo->prepare('INSERT INTO holdings_receipts (user_id, operation_id, payload_hash, item_count) VALUES (?, ?, ?, 0)')
        ->execute([$uid, $key, $fingerprint]);
    $pdo->commit();
    json_out(['ok' => true, 'attached' => $attached]);
}

if ($action === 'add_personal') {
    $id = $b['operation_id'] ?? null;
    if (!holding_uuid($id)) json_out(['error' => 'invalid_holding'], 400);
    $labels = personal_labels($b);
    $qty = collection_int($b['quantity'] ?? null, 1, 1000000);
    $file = $b['drive_file_id'] ?? null;
    if ($file !== null && !is_string($file)) json_out(['error' => 'invalid_drive_image'], 400);
    $pending = ($b['image_pending'] ?? false) === true;
    if ($pending && $file !== null) json_out(['error' => 'invalid_holding'], 400);
    $old = replacement_file($b, $file);
    $parts = ['personal', $labels, $qty, $file];
    if ($old !== null) $parts[] = $old;
    if ($pending) $parts[] = 'image_pending';
    $signature = hash('sha256', json_encode($parts, JSON_THROW_ON_ERROR));
    $receipt = collection_receipt($pdo, $uid, $id);
    if ($receipt) check_collection_receipt($receipt, $signature);
    $image = $file === null ? null : require_drive_image($file, $uid);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $receipt = collection_receipt($pdo, $uid, $id);
    if ($receipt) {
        $pdo->rollBack();
        check_collection_receipt($receipt, $signature);
    }
    if ($old === null || !replace_pose_image($pdo, $uid, $labels, $old, $image, $qty, null)) {
        insert_personal_holding($pdo, $uid, $id, $labels, $qty, $old === null ? $image : null, $pending);
    }
    $pdo->prepare('INSERT INTO holdings_receipts (user_id, operation_id, payload_hash, item_count) VALUES (?, ?, ?, 1)')
        ->execute([$uid, $id, $signature]);
    $pdo->commit();
    json_out(['ok' => true, 'added' => 1]);
}

if ($action === 'add') {
    $key = $b['operation_id'] ?? null;
    if ($key !== null && (!is_string($key) || !preg_match('/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/D', $key))) {
        json_out(['error' => 'invalid_holding'], 400);
    }
    $items = collection_items($pdo, $b['items'] ?? []);
    $fingerprint = hash('sha256', json_encode($items, JSON_THROW_ON_ERROR));
    $receipt = collection_receipt($pdo, $uid, $key);
    if ($receipt) check_collection_receipt($receipt, $fingerprint);

    // Validate external files outside the database transaction.
    $driveRefs = [];
    foreach ($items as $item) {
        $file = $item['drive_file_id'];
        if ($file !== null) $driveRefs[$file] ??= require_drive_image($file, $uid);
    }

    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $receipt = collection_receipt($pdo, $uid, $key);
    if ($receipt) {
        $pdo->rollBack();
        check_collection_receipt($receipt, $fingerprint);
    }
    apply_collection_items($pdo, $uid, $items, $driveRefs);
    if ($key !== null) {
        $pdo->prepare('INSERT INTO holdings_receipts (user_id, operation_id, payload_hash, item_count) VALUES (?, ?, ?, ?)')
            ->execute([$uid, $key, $fingerprint, count($items)]);
    }
    $pdo->commit();
    json_out(['ok' => true, 'added' => count($items)]);
}

if ($action === 'restore_preview' || $action === 'restore') {
    $photos = read_collection_backup($pdo, $b['csv'] ?? null);
    if ($action === 'restore_preview') {
        [, $plan] = collection_restore_plan($pdo, $uid, $photos);
        json_out($plan);
    }

    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    [$items, $plan, $personal] = collection_restore_plan($pdo, $uid, $photos);
    apply_collection_items($pdo, $uid, $items);
    foreach ($personal as $photo) {
        $id = vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex(random_bytes(16)), 4));
        insert_personal_holding($pdo, $uid, $id, $photo, $photo['quantity'], null, false, $photo['acquired_on'] ?? null);
    }
    // CSV の取得日が今の記録より前なら、その日に合わせる（すでに持っていた写真も含む）
    $earlier = $pdo->prepare('UPDATE holdings SET acquired_on = ? WHERE user_id = ? AND catalog_id = ? AND (acquired_on IS NULL OR acquired_on > ?)');
    foreach ($photos as $cid => $photo) {
        if (empty($photo['personal']) && !empty($photo['acquired_on'])) {
            $earlier->execute([$photo['acquired_on'], $uid, $cid, $photo['acquired_on']]);
        }
    }
    $pdo->commit();
    json_out($plan);
}

if ($action === 'acquired') {
    $date = holding_date($b['date'] ?? null);
    if ($date === null) json_out(['error' => 'invalid_acquired_date'], 400);
    ensure_holding_dates($pdo);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    if (array_key_exists('catalog_id', $b) && $b['catalog_id'] !== null) {
        // カタログの写真は、同じ写真の行（画像ごとの行を含む）をまとめて同じ取得日にする
        [$table, $column, $key] = ['holdings', 'catalog_id', collection_int($b['catalog_id'], 1, 2147483647)];
    } else {
        [$table, $key] = mutable_holding($b['id'] ?? null);
        $column = 'id';
    }
    // MySQL の rowCount は値が変わらない行を数えないため、有無は SELECT で確かめる
    $exists = $pdo->prepare("SELECT 1 FROM $table WHERE user_id = ? AND $column = ? LIMIT 1");
    $exists->execute([$uid, $key]);
    if (!$exists->fetchColumn()) {
        $pdo->rollBack();
        json_out(['error' => 'not_found'], 404);
    }
    $pdo->prepare("UPDATE $table SET acquired_on = ? WHERE user_id = ? AND $column = ?")->execute([$date, $uid, $key]);
    $pdo->commit();
    json_out(['ok' => true, 'acquired_on' => $date]);
}

if ($action === 'update_pose') {
    require __DIR__ . '/holdings-pose.php';
    update_pose_quantity($pdo, $uid, $b);
}

if ($action === 'update') {
    [$table, $id] = mutable_holding($b['id'] ?? null);
    $qty = collection_int($b['quantity'] ?? null, 0, 1000000);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    if (array_key_exists('expected_quantity', $b)) {
        $expected = collection_int($b['expected_quantity'], 0, 2147483647);
        $stmt = $pdo->prepare("SELECT quantity FROM $table WHERE id = ? AND user_id = ?");
        $stmt->execute([$id, $uid]);
        $current = $stmt->fetchColumn();
        if (($current === false && $qty === 0) || ($current !== false && (int)$current === $qty)) {
            $pdo->commit();
            json_out(['ok' => true]);
        }
        if ($current === false || (int)$current !== $expected) {
            $pdo->rollBack();
            json_out(['error' => 'quantity_changed', 'quantity' => $current === false ? null : (int)$current], 409);
        }
    }
    if ($qty === 0) {
        $pdo->prepare("DELETE FROM $table WHERE id = :id AND user_id = :u")->execute([':id' => $id, ':u' => $uid]);
    } else {
        $pdo->prepare("UPDATE $table SET quantity = :q, updated_at = CURRENT_TIMESTAMP WHERE id = :id AND user_id = :u")
            ->execute([':q' => $qty, ':id' => $id, ':u' => $uid]);
    }
    $pdo->commit();
    json_out(['ok' => true]);
}

if ($action === 'delete') {
    [$table, $id] = mutable_holding($b['id'] ?? null);
    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $pdo->prepare("DELETE FROM $table WHERE id = ? AND user_id = ?")->execute([$id, $uid]);
    $pdo->commit();
    json_out(['ok' => true]);
}

json_out(['error' => 'unknown_action'], 400);
