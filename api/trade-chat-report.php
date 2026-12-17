<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-report.php';
require_once __DIR__ . '/trade-threads.php';
require_once __DIR__ . '/trade-chat.php';

/**
 * メッセージ相手の通報。通常の本文は暗号文のまま保管し、
 * 通報者が自分の端末で復号した直近のやり取り（任意）を添えてもらい、それを管理者に送る。
 * 添付された本文はサーバー側で真正性を確かめられないため、メールにもその旨を書く。
 * 相談（thread）の通報では、あわせて会話を止められる（以後どちらからも送れず、新しい相談も始められない）。
 */

const TRADE_CHAT_REPORTS_PER_HOUR = 5;

function ensure_trade_chat_report_table(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    $mysql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
    $id = $mysql ? 'BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $pdo->exec("CREATE TABLE IF NOT EXISTS trade_chat_reports (
        id $id,
        reporter_id BIGINT NOT NULL,
        reported_id BIGINT,
        kind VARCHAR(10) NOT NULL,
        target VARCHAR(32) NOT NULL,
        reason TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        mail_sent INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0
    )");
    try { $pdo->exec('CREATE UNIQUE INDEX trade_chat_reports_once ON trade_chat_reports (reporter_id, kind, target)'); } catch (Throwable $e) { /* 既にある */ }
}

function deliver_trade_chat_report(PDO $pdo, int $reportId): bool {
    $stmt = $pdo->prepare('SELECT * FROM trade_chat_reports WHERE id = ? AND mail_sent = 0');
    $stmt->execute([$reportId]);
    $row = $stmt->fetch();
    if (!$row || (int)$row['attempts'] >= 10) return false;
    $claim = $pdo->prepare('UPDATE trade_chat_reports SET attempts = attempts + 1 WHERE id = ? AND attempts = ?');
    $claim->execute([$reportId, (int)$row['attempts']]);
    if (!$claim->rowCount()) return false;
    $lines = [];
    foreach (json_decode((string)$row['excerpt'], true) ?: [] as $entry) {
        $who = !empty($entry['mine']) ? '通報者' : '相手';
        $when = date('Y-m-d H:i', (int)($entry['at'] ?? 0));
        $lines[] = "[{$when}] {$who}: " . str_replace(["\r", "\n"], ' ', (string)($entry['text'] ?? ''));
    }
    $kind = $row['kind'] === 'thread' ? '募集への相談' : 'QR交換のメッセージ';
    $body = "種類: {$kind}\n対象ID: {$row['target']}\n通報された利用者ID: " . ($row['reported_id'] ?? '不明（相手未参加）')
        . "\n通報者ID: {$row['reporter_id']}\n\n通報理由\n{$row['reason']}\n\n"
        . ($lines ? "通報者が添えたやり取り（端末で復号した内容。サーバーでは真正性を確認できません）\n" . implode("\n", $lines) : '（やり取りの添付なし）');
    if (!send_trade_report_mail($body, '[櫻フォト] メッセージ相手の通報')) return false;
    $pdo->prepare('UPDATE trade_chat_reports SET mail_sent = 1 WHERE id = ?')->execute([$reportId]);
    return true;
}

function report_trade_chat(PDO $pdo, int $uid, array $body): never {
    ensure_trade_chat_report_table($pdo);
    $kind = $body['kind'] ?? '';
    $reason = trade_text($body, 'reason', 600);
    if (!in_array($kind, ['thread', 'exchange'], true) || $reason === '') json_out(['error' => 'invalid_trade_report'], 400);

    if ($kind === 'thread') {
        ensure_trade_thread_tables($pdo);
        [$row, $peer] = thread_access($pdo, $uid, $body['thread'] ?? null);
        $target = (string)(int)$row['id'];
        $reported = $peer;
        $mine = $pdo->prepare('SELECT id, sender_id FROM trade_thread_messages WHERE thread_id = ?');
        $mine->execute([(int)$row['id']]);
    } else {
        ensure_trade_chat_table($pdo);
        $token = exchange_token($body['exchange'] ?? null);
        [, $owner, $guest] = trade_chat_access($pdo, $uid, $token, false);
        $target = $token;
        $reported = $uid === $owner ? $guest : $owner;
        $mine = $pdo->prepare('SELECT id, sender_id FROM trade_chat WHERE exchange_token = ?');
        $mine->execute([$token]);
    }
    // 添付は、その会話に実在するメッセージ ID で、送り手が合っているものだけ残す（本文そのものは検証できない）
    $senders = array_column($mine->fetchAll(), 'sender_id', 'id');
    $excerpt = [];
    $input = $body['excerpt'] ?? [];
    if (!is_array($input)) json_out(['error' => 'invalid_trade_report'], 400);
    foreach (array_slice($input, -20) as $entry) {
        if (!is_array($entry) || !isset($entry['id'], $entry['text']) || !is_string($entry['text'])) continue;
        $id = (int)$entry['id'];
        if (!isset($senders[$id])) continue;
        $mineFlag = (int)$senders[$id] === $uid;
        if ($mineFlag !== !empty($entry['mine'])) continue;
        $excerpt[] = ['id' => $id, 'mine' => $mineFlag, 'at' => (int)($entry['at'] ?? 0), 'text' => mb_substr($entry['text'], 0, 500)];
    }

    if ($kind === 'thread' && ($body['block'] ?? false) === true) {
        $pdo->prepare('UPDATE trade_threads SET blocked_by = ? WHERE id = ? AND blocked_by IS NULL')->execute([$uid, (int)$target]);
    }
    $existing = $pdo->prepare('SELECT mail_sent FROM trade_chat_reports WHERE reporter_id = ? AND kind = ? AND target = ?');
    $existing->execute([$uid, $kind, $target]);
    $sent = $existing->fetchColumn();
    if ($sent !== false) json_out(['ok' => true, 'already_reported' => true, 'mail_sent' => (bool)$sent]);
    $count = $pdo->prepare('SELECT COUNT(*) FROM trade_chat_reports WHERE reporter_id = ? AND created_at >= ?');
    $count->execute([$uid, time() - 3600]);
    if ((int)$count->fetchColumn() >= TRADE_CHAT_REPORTS_PER_HOUR) json_out(['error' => 'rate_limited'], 429);
    $pdo->prepare('INSERT INTO trade_chat_reports (reporter_id, reported_id, kind, target, reason, excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        ->execute([$uid, $reported, $kind, $target, $reason, json_encode($excerpt, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), time()]);
    $reportId = (int)$pdo->lastInsertId();
    json_out(['ok' => true, 'mail_sent' => deliver_trade_chat_report($pdo, $reportId)]);
}
