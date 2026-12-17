<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-exchange.php';
require_once __DIR__ . '/trade-threads.php';

/**
 * 交換相手とのメッセージ（アカウント鍵を使った本文の暗号化）。
 * 相談メッセージと同じく、利用者ごとの P-256 の鍵（アカウントの鍵）で ECDH して暗号化する。
 * メッセージの保存内容は暗号文・IV と、どの公開鍵どうしで暗号化したか（spub / rpub）だけ。
 * 参加できるのは、交換の持ち主と、コードで参加した・最初に書き込んだ・交換を完了した相手 1 人だけ。
 * 持ち主は、相手が決まるまでは送れない（誰の鍵で暗号化するか決まらないため）。
 */

const TRADE_CHAT_MAX_CT = 3000;       // base64url の暗号文の最大長（本文 500 文字を 128 バイト単位にそろえた分＋余裕）
const TRADE_CHAT_PER_MINUTE = 20;
const TRADE_CHAT_KEEP_AFTER_EXPIRY = 6 * 3600;

function ensure_trade_chat_table(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    $mysql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
    $id = $mysql ? 'BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $pdo->exec("CREATE TABLE IF NOT EXISTS trade_chat (
        id $id,
        exchange_token CHAR(32) NOT NULL,
        sender_id BIGINT NOT NULL,
        iv VARCHAR(24) NOT NULL,
        ct TEXT NOT NULL,
        created_at BIGINT NOT NULL
    )");
    try { $pdo->exec('CREATE INDEX trade_chat_exchange ON trade_chat (exchange_token, id)'); } catch (Throwable $e) { /* 既にある */ }
    foreach (['spub VARCHAR(100)', 'rpub VARCHAR(100)'] as $column) {
        try { $pdo->exec('ALTER TABLE trade_chat ADD COLUMN ' . $column); } catch (Throwable $e) { /* 既にある */ }
    }
}

/** 参加者として扱えるか。exchange 行と、相手（ゲスト）の ID を返す */
function trade_chat_access(PDO $pdo, int $uid, string $token, bool $writing): array {
    $row = exchange_row($pdo, $token);
    if (!$row) json_out(['error' => 'exchange_unavailable'], 404);
    $cutoff = max((int)$row['expires_at'], (int)($row['completed_at'] ?? 0)) + TRADE_CHAT_KEEP_AFTER_EXPIRY;
    if ($cutoff < time()) json_out(['error' => 'exchange_unavailable'], 404);
    $owner = (int)$row['owner_id'];
    $guest = $row['partner_id'] !== null ? (int)$row['partner_id'] : null;
    if ($guest === null) {
        $stmt = $pdo->prepare('SELECT sender_id FROM trade_chat WHERE exchange_token = ? AND sender_id <> ? ORDER BY id LIMIT 1');
        $stmt->execute([$token, $owner]);
        $first = $stmt->fetchColumn();
        $guest = $first === false ? null : (int)$first;
    }
    if ($uid === $owner) return [$row, $owner, $guest];
    if ($guest !== null && $guest !== $uid) json_out(['error' => 'exchange_unavailable'], 404);
    if ($guest === null && $writing && (int)$row['expires_at'] < time()) json_out(['error' => 'exchange_unavailable'], 404);
    return [$row, $owner, $guest];
}

function get_trade_chat(PDO $pdo, int $uid): never {
    ensure_trade_chat_table($pdo);
    $token = exchange_token($_GET['exchange'] ?? null);
    ensure_trade_thread_tables($pdo);
    [, $owner, $guest] = trade_chat_access($pdo, $uid, $token, false);
    $after = max(0, (int)($_GET['after'] ?? 0));
    $stmt = $pdo->prepare('SELECT id, sender_id, spub, rpub, iv, ct, created_at FROM trade_chat
        WHERE exchange_token = ? AND id > ? ORDER BY id LIMIT 100');
    $stmt->execute([$token, $after]);
    $messages = array_map(static fn($m) => [
        'id' => (int)$m['id'], 'mine' => (int)$m['sender_id'] === $uid,
        'spub' => $m['spub'], 'rpub' => $m['rpub'],
        'iv' => $m['iv'], 'ct' => $m['ct'], 'at' => (int)$m['created_at'],
    ], $stmt->fetchAll());
    $peer = $uid === $owner ? $guest : $owner;
    json_out(['messages' => $messages, 'peer' => $uid === $owner ? $guest !== null : true,
        'peer_pub' => $peer !== null ? thread_key_of($pdo, $peer) : null, 'my_key' => thread_my_key($pdo, $uid)]);
}

function send_trade_chat(PDO $pdo, int $uid, array $body): never {
    ensure_trade_chat_table($pdo);
    $token = exchange_token($body['exchange'] ?? null);
    [$iv, $ct] = chat_envelope($body, TRADE_CHAT_MAX_CT);
    ensure_trade_thread_tables($pdo);
    [, $owner, $guest] = trade_chat_access($pdo, $uid, $token, true);
    $peer = $uid === $owner ? $guest : $owner;
    if ($peer === null) json_out(['error' => 'chat_no_peer'], 409);
    $spub = thread_pub($body['spub'] ?? null);
    $rpub = thread_pub($body['rpub'] ?? null);
    if ($spub !== thread_key_of($pdo, $uid) || $rpub !== thread_key_of($pdo, $peer)) json_out(['error' => 'thread_key_changed'], 409);
    $recent = $pdo->prepare('SELECT COUNT(*) FROM trade_chat WHERE sender_id = ? AND created_at >= ?');
    $recent->execute([$uid, time() - 60]);
    if ((int)$recent->fetchColumn() >= TRADE_CHAT_PER_MINUTE) json_out(['error' => 'rate_limited'], 429);
    $now = time();
    $pdo->prepare('INSERT INTO trade_chat (exchange_token, sender_id, spub, rpub, iv, ct, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        ->execute([$token, $uid, $spub, $rpub, $iv, $ct, $now]);
    $id = (int)$pdo->lastInsertId();
    // 期限から 1 日以上たった交換のメッセージは、書き込みのついでに片付ける
    $pdo->prepare('DELETE FROM trade_chat WHERE exchange_token IN (
        SELECT token FROM trade_exchanges WHERE expires_at < ? AND (completed_at IS NULL OR completed_at < ?))')
        ->execute([$now - 86400, $now - 86400]);
    json_out(['ok' => true, 'id' => $id, 'at' => $now]);
}
