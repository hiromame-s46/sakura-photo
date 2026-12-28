<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-report.php';
// Keep the original moderation inbox, including unresolved reports from older releases.
function ensure_comment_report_table(PDO $pdo): void {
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

function deliver_comment_report(PDO $pdo, int $reportId): bool {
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
    $public = $row['kind'] === 'comment';
    $kind = $public ? '公開コメント' : ($row['kind'] === 'thread' ? '募集への相談' : 'QR交換のメッセージ');
    $body = "種類: {$kind}\n対象ID: {$row['target']}\n通報された利用者ID: " . ($row['reported_id'] ?? '不明（相手未参加）')
        . "\n通報者ID: {$row['reporter_id']}\n\n通報理由\n{$row['reason']}\n\n"
        . ($lines ? ($public ? "通報時の公開コメント\n" : "通報者が添えたやり取り（端末で復号した内容。サーバーでは真正性を確認できません）\n") . implode("\n", $lines) : '（やり取りの添付なし）');
    if (!send_trade_report_mail($body, $public ? '[櫻フォト] 公開コメントの通報' : '[櫻フォト] メッセージ相手の通報')) return false;
    $pdo->prepare('UPDATE trade_chat_reports SET mail_sent = 1 WHERE id = ?')->execute([$reportId]);
    return true;
}

// Only the server's copy of the public comment can be attached to a report.
function report_listing_comment(PDO $pdo, int $uid, array $input, string $token, string $id): never {
    $reason = trade_text($input, 'reason', 600);
    if ($reason === '') json_out(['error' => 'invalid_trade_report'], 400);
    $query = $pdo->prepare('SELECT user_id, body, created_at FROM trade_public_comments WHERE listing_token = ? AND id = ?');
    $query->execute([$token, $id]);
    $comment = $query->fetch();
    if (!$comment || (int)$comment['user_id'] === $uid) json_out(['error' => 'not_found'], 404);
    $existing = $pdo->prepare("SELECT mail_sent FROM trade_chat_reports WHERE reporter_id = ? AND kind = 'comment' AND target = ?");
    $existing->execute([$uid, $id]);
    $sent = $existing->fetchColumn();
    if ($sent !== false) {
        $pdo->commit();
        json_out(['ok' => true, 'already_reported' => true, 'mail_sent' => (bool)$sent]);
    }
    $count = $pdo->prepare('SELECT COUNT(*) FROM trade_chat_reports WHERE reporter_id = ? AND created_at >= ?');
    $count->execute([$uid, time() - 3600]);
    if ((int)$count->fetchColumn() >= 5) json_out(['error' => 'rate_limited'], 429);
    $excerpt = [['mine' => false, 'at' => (int)$comment['created_at'], 'text' => $comment['body']]];
    $pdo->prepare("INSERT INTO trade_chat_reports (reporter_id, reported_id, kind, target, reason, excerpt, created_at)
                   VALUES (?, ?, 'comment', ?, ?, ?, ?)")
        ->execute([$uid, $comment['user_id'], $id, $reason, json_encode($excerpt, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), time()]);
    $reportId = (int)$pdo->lastInsertId();
    $pdo->commit();
    json_out(['ok' => true, 'mail_sent' => deliver_comment_report($pdo, $reportId)]);
}
