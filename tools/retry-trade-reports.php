<?php
/** Send due trade report notifications. Run from the server scheduler. */
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require __DIR__ . '/../api/bootstrap.php';
require __DIR__ . '/../api/trade-report.php';

$pdo = db();
$stmt = $pdo->prepare('SELECT reporter_id, listing_token FROM trade_report_notifications
    WHERE due_at <= ? ORDER BY due_at LIMIT 20');
$stmt->execute([time()]);
foreach ($stmt->fetchAll() as $job) {
    deliver_trade_report($pdo, (int)$job['reporter_id'], $job['listing_token']);
}

// 公開コメント・旧版の通報（送れなかったメールを再試行。1件につき最大10回）
require_once __DIR__ . '/../api/trade-comment-report.php';
ensure_comment_report_table($pdo);
$chat = $pdo->prepare('SELECT id FROM trade_chat_reports WHERE mail_sent = 0 AND attempts < 10 AND created_at >= ? ORDER BY id LIMIT 20');
$chat->execute([time() - 7 * 86400]);
foreach ($chat->fetchAll(PDO::FETCH_COLUMN) as $reportId) {
    deliver_comment_report($pdo, (int)$reportId);
}
