<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-plans.php';
require_once __DIR__ . '/trade-exchange.php';
require_once __DIR__ . '/trade-exchange-images.php';
require_once __DIR__ . '/trade-settlement.php';

/**
 * 共有の交換予定（会話での「交換の提案」）の合意と受け渡し。
 * 1. 提案に合意する（plan_agree）: いまの内容（revision）を確認したことを記録する。
 *    ふたりがそろうと交換予定として確定し、合意前に記録されていた発送・到着も所持へ反映する。
 *    画像を渡す設定なら、端末は合意の前に自分の渡す写真の画像をこの交換に預ける（plan_handover）。
 *    相手は最初から決まっている（partner_id を入れておく）ので、QR やコードは要らない。
 * 2. 受け渡し: 郵送なら発送・到着の記録ごとに自分の分だけ反映する（trade-plans.php）。
 *    手渡しなら、ふたりがそれぞれ「受け渡し完了」を押す（plan_handover_confirm）と、
 *    残りの分を反映して1つの交換として確定する。
 *    どちらもそろったら、所持枚数・ふたりの募集・交換履歴・予定の状態を確定する。
 *    預けた画像は、交換が終わった時点で相手が受け取れる（既存の exchange_image_manifest）。
 */

const SHARED_PLAN_EXCHANGE_TTL = 30 * 86400; // 受け渡し用の交換を開いておく長さ（予定が planned の間だけ有効）

/** 予定の内容を、用意済みの（まだ終わっていない）交換にも写す */
function sync_shared_plan_exchange(PDO $pdo, string $planId): void {
    $stmt = $pdo->prepare('SELECT * FROM trade_plans WHERE id = ?');
    $stmt->execute([$planId]);
    $plan = $stmt->fetch();
    if (!$plan || !$plan['exchange_token']) return;
    $exchange = exchange_row($pdo, $plan['exchange_token']);
    if (!$exchange || $exchange['completed_at'] !== null) return;
    $payload = json_decode($exchange['payload'], true, 512, JSON_THROW_ON_ERROR);
    $payload['give'] = json_decode($plan['give'], true, 512, JSON_THROW_ON_ERROR);
    $payload['want'] = json_decode($plan['want'], true, 512, JSON_THROW_ON_ERROR);
    $pdo->prepare('UPDATE trade_exchanges SET payload = ? WHERE token = ?')
        ->execute([json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), $exchange['token']]);
}

/** 受け渡し用の交換を用意して token を返す（既にあれば期限を延ばして使い回す） */
function ensure_shared_plan_exchange(PDO $pdo, array $plan): string {
    $owner = (int)$plan['user_id'];
    $payload = [
        'alias' => plan_owner_alias($pdo, $plan),
        'give' => json_decode($plan['give'], true, 512, JSON_THROW_ON_ERROR),
        'want' => json_decode($plan['want'], true, 512, JSON_THROW_ON_ERROR),
        'plan_id' => $plan['id'],
    ];
    $json = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    $expires = time() + SHARED_PLAN_EXCHANGE_TTL;
    if ($plan['exchange_token']) {
        $existing = exchange_row($pdo, $plan['exchange_token']);
        if ($existing && $existing['completed_at'] === null && (int)$existing['owner_id'] === $owner) {
            $pdo->prepare('UPDATE trade_exchanges SET payload = ?, expires_at = ?, partner_id = ? WHERE token = ?')
                ->execute([$json, $expires, (int)$plan['partner_user_id'], $existing['token']]);
            return $existing['token'];
        }
    }
    $token = bin2hex(random_bytes(16));
    $pdo->prepare('INSERT INTO trade_exchanges (token, owner_id, listing_token, listing_revision, payload, expires_at, partner_id)
        VALUES (?, ?, ?, 0, ?, ?, ?)')->execute([$token, $owner, str_repeat('0', 32), $json, $expires, (int)$plan['partner_user_id']]);
    $pdo->prepare('UPDATE trade_plans SET exchange_token = ? WHERE id = ?')->execute([$token, $plan['id']]);
    return $token;
}

function shared_plan_or_fail(PDO $pdo, int $uid, array $body, bool $lock = false): array {
    [$plan, $isOwner] = plan_for_user($pdo, plan_id($body), $uid, $lock);
    if (!plan_is_shared($plan)) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        json_out(['error' => 'plan_unavailable'], 404);
    }
    return [$plan, $isOwner];
}

function prepare_shared_plan_handover(PDO $pdo, int $uid, array $body): never {
    [$plan] = shared_plan_or_fail($pdo, $uid, $body);
    if ($plan['status'] !== 'planned') json_out(['error' => 'plan_unavailable'], 404);
    json_out(['token' => ensure_shared_plan_exchange($pdo, $plan)]);
}

/** 4つの面のうち未反映のものを反映する。$recordedOnly なら発送・到着を記録済みの面だけ */
function apply_plan_sides(PDO $pdo, array $plan, bool $recordedOnly): void {
    [$give, $want] = plan_cards($plan);
    $owner = (int)$plan['user_id'];
    $peer = (int)$plan['partner_user_id'];
    // [反映先ユーザー, 渡す分として取り除くカード, 受け取る分として足すカード, 日付の欄, 反映済みの欄]
    $sides = [
        [$owner, $give, [], 'shipped_at', 'owner_give_applied_at'],
        [$peer, $want, [], 'peer_shipped_at', 'peer_give_applied_at'],
        [$owner, [], $want, 'received_at', 'owner_want_applied_at'],
        [$peer, [], $give, 'peer_received_at', 'peer_want_applied_at'],
    ];
    foreach ($sides as [$sideUid, $sideGive, $sideWant, $dateColumn, $appliedColumn]) {
        if (($plan[$appliedColumn] ?? null) !== null) continue;
        if (!$sideGive && !$sideWant) continue;
        if ($recordedOnly && ($plan[$dateColumn] ?? null) === null) continue;
        if ($sideGive) apply_plan_give($pdo, $sideUid, $sideGive);
        if ($sideWant) apply_plan_want($pdo, $sideUid, $sideWant);
        $pdo->prepare("UPDATE trade_plans SET $appliedColumn = ?, updated_at = ? WHERE id = ?")
            ->execute([time(), time(), $plan['id']]);
    }
}

/** 予定を1つの交換として終える（画像の整理・交換履歴・状態）。呼び出し側のトランザクション内 */
function finalize_shared_plan(PDO $pdo, array $plan): string {
    [$give, $want] = plan_cards($plan);
    $owner = (int)$plan['user_id'];
    $peer = (int)$plan['partner_user_id'];
    $token = ensure_shared_plan_exchange($pdo, $plan);
    // 預けた画像のうち、最終的に渡さないことになった写真の分は捨てる
    foreach ([[$owner, $give, (int)$plan['share_images']], [$peer, $want, (int)$plan['peer_share_images']]] as [$sender, $cards, $share]) {
        $keep = $share === 1 ? array_map(fn($card) => (int)$card['catalog_id'], $cards) : [];
        $sql = 'FROM trade_exchange_images WHERE exchange_token = ? AND sender_id = ?';
        if ($keep) $sql .= ' AND catalog_id NOT IN (' . implode(', ', array_fill(0, count($keep), '?')) . ')';
        $pdo->prepare('DELETE ' . $sql)->execute([$token, $sender, ...$keep]);
    }
    $now = time();
    $payload = ['alias' => plan_owner_alias($pdo, $plan), 'give' => $give, 'want' => $want, 'plan_id' => $plan['id']];
    $pdo->prepare('UPDATE trade_exchanges SET partner_id = ?, partner_name = ?, completed_at = ?, payload = ? WHERE token = ?')
        ->execute([$peer, mb_substr((string)$plan['partner_name'], 0, 80), $now,
            json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), $token]);
    $pdo->prepare("UPDATE trade_plans SET status = 'done', exchange_token = ?, updated_at = ? WHERE id = ?")
        ->execute([$token, $now, $plan['id']]);
    return $token;
}

/** 共有の予定をロックして対象の行と revision を返す共通処理 */
function shared_plan_locked(PDO $pdo, int $uid, array $body): array {
    $initial = shared_plan_or_fail($pdo, $uid, $body)[0];
    $owner = (int)$initial['user_id'];
    $peer = (int)$initial['partner_user_id'];
    $pdo->beginTransaction();
    lock_collection($pdo, min($owner, $peer));
    lock_collection($pdo, max($owner, $peer));
    [$plan, $isOwner] = shared_plan_or_fail($pdo, $uid, $body, true);
    if ($plan['status'] !== 'planned') {
        $pdo->rollBack();
        json_out(['error' => 'plan_unavailable'], 404);
    }
    $revision = filter_var($body['revision'] ?? null, FILTER_VALIDATE_INT);
    if ($revision !== (int)$plan['revision']) {
        $pdo->rollBack();
        json_out(['error' => 'plan_changed'], 409);
    }
    return [$plan, $isOwner, $revision];
}

/**
 * 提案への合意。on=false で取り消し。
 * ふたりそろうと交換予定として確定し、合意前に記録した発送・到着も反映する。
 * 郵送の記録が両方の分そろっていたら、そのまま交換を終える。
 */
function agree_shared_plan(PDO $pdo, int $uid, array $body): never {
    $id = plan_id($body);
    $on = ($body['on'] ?? true) !== false;
    [$plan, $isOwner, $revision] = shared_plan_locked($pdo, $uid, $body);
    $mine = $isOwner ? 'owner_confirmed' : 'peer_confirmed';
    $theirs = $isOwner ? 'peer_confirmed' : 'owner_confirmed';
    $pdo->prepare("UPDATE trade_plans SET $mine = ?, updated_at = ? WHERE id = ?")->execute([$on ? $revision : null, time(), $id]);
    $agreed = $on && (int)($plan[$theirs] ?? 0) === $revision;
    $done = false;
    if ($agreed) {
        $plan[$mine] = $revision;
        apply_plan_sides($pdo, $plan, true);
        $row = plan_for_user($pdo, $id, $uid, true)[0];
        if (plan_all_applied($row)) {
            finalize_shared_plan($pdo, $row);
            $done = true;
        }
    }
    $pdo->commit();
    $row = plan_for_user($pdo, $id, $uid)[0];
    json_out(['ok' => true, 'agreed' => $agreed, 'done' => $done,
        'plan' => trade_plan_public($row, $uid, $pdo)]);
}

/**
 * 手渡しの「受け渡し完了」。on=false で取り消し。
 * 合意した予定でのみ押せ、ふたりそろうと残りの分を反映して交換を確定する。
 */
function handover_shared_plan(PDO $pdo, int $uid, array $body): never {
    $id = plan_id($body);
    $on = ($body['on'] ?? true) !== false;
    [$plan, $isOwner, $revision] = shared_plan_locked($pdo, $uid, $body);
    if ((int)($plan['owner_confirmed'] ?? 0) !== $revision || (int)($plan['peer_confirmed'] ?? 0) !== $revision) {
        $pdo->rollBack();
        json_out(['error' => 'plan_not_agreed'], 409);
    }
    $mine = $isOwner ? 'owner_handover' : 'peer_handover';
    $theirs = $isOwner ? 'peer_handover' : 'owner_handover';
    $pdo->prepare("UPDATE trade_plans SET $mine = ?, updated_at = ? WHERE id = ?")->execute([$on ? $revision : null, time(), $id]);
    $done = false;
    if ($on && (int)($plan[$theirs] ?? 0) === $revision) {
        $plan[$mine] = $revision;
        apply_plan_sides($pdo, $plan, false);
        $row = plan_for_user($pdo, $id, $uid, true)[0];
        finalize_shared_plan($pdo, $row);
        $done = true;
    }
    $pdo->commit();
    $row = plan_for_user($pdo, $id, $uid)[0];
    json_out(['ok' => true, 'done' => $done, 'plan' => trade_plan_public($row, $uid, $pdo)]);
}

/** 旧クライアント向けの別名。合意とは取り違えないよう、合意として扱う（確定はしない） */
function confirm_shared_plan(PDO $pdo, int $uid, array $body): never {
    agree_shared_plan($pdo, $uid, $body);
}


/** 自分だけの交換予定を、メッセージの相手との共有の予定にする */
function share_trade_plan(PDO $pdo, int $uid, array $body): never {
    require_once __DIR__ . '/trade-threads.php';
    $id = plan_id($body);
    [$plan, $isOwner] = plan_for_user($pdo, $id, $uid);
    if (!$isOwner || $plan['status'] !== 'planned') json_out(['error' => 'plan_unavailable'], 404);
    if (plan_any_applied($plan)) json_out(['error' => 'plan_already_applied'], 409);
    [$thread, $peer] = thread_access($pdo, $uid, $body['thread'] ?? null);
    if ($thread['blocked_by'] !== null) json_out(['error' => 'thread_blocked'], 403);
    if (plan_is_shared($plan) && (int)$plan['thread_id'] !== (int)$thread['id']) json_out(['error' => 'plan_unavailable'], 404);
    // 相手が確定している分と重ならないか（相手が渡す分 = この予定の求）
    $want = json_decode($plan['want'], true, 512, JSON_THROW_ON_ERROR);
    if ($want) {
        $stock = $pdo->prepare('SELECT catalog_id, SUM(quantity) AS total FROM holdings WHERE user_id = ? GROUP BY catalog_id');
        $stock->execute([$peer]);
        $quantities = array_column($stock->fetchAll(), 'total', 'catalog_id');
        $reserved = plan_commitments($pdo, $peer, $id);
        foreach ($want as $card) {
            $left = (int)($quantities[$card['catalog_id']] ?? 0) - (int)($reserved[(int)$card['catalog_id']] ?? 0);
            if ($left < (int)$card['quantity']) json_out(['error' => 'plan_peer_stock'], 409);
        }
    }
    $pdo->prepare('UPDATE trade_plans SET thread_id = ?, partner_user_id = ?, revision = revision + 1, edited_by = ?,
        owner_confirmed = NULL, peer_confirmed = NULL, owner_handover = NULL, peer_handover = NULL, updated_at = ? WHERE id = ?')
        ->execute([(int)$thread['id'], $peer, $uid, time(), $id]);
    json_out(['ok' => true, 'plan' => trade_plan_public(plan_for_user($pdo, $id, $uid)[0], $uid, $pdo)]);
}
