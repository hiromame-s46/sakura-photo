<?php
declare(strict_types=1);

require_once __DIR__ . '/holdings-write.php';

function send_trade_report_mail(string $body, string $subject = '[櫻フォト] トレード募集の通報'): bool {
    $mailCore = __DIR__ . '/../../mail-system/system/mail.php';
    if (!is_file($mailCore)) return false;
    try {
        require_once $mailCore;
        $recipient = env('FORM_ADMIN_EMAIL', (string)(getenv('FORM_ADMIN_EMAIL') ?: ''));
        if (!filter_var($recipient, FILTER_VALIDATE_EMAIL)) return false;
        return todo_mail_send([$recipient], $subject, $body, '');
    } catch (Throwable $error) {
        error_log('[photos] trade report mail failed');
        return false;
    }
}

function deliver_trade_report(PDO $pdo, int $uid, string $token): bool {
    $select = $pdo->prepare('SELECT job.due_at, job.attempts, report.listing_owner_id, report.reason
        FROM trade_report_notifications job JOIN trade_reports report
          ON report.reporter_id = job.reporter_id AND report.listing_token = job.listing_token
        WHERE job.reporter_id = ? AND job.listing_token = ? AND report.mail_sent = 0');
    $select->execute([$uid, $token]);
    $row = $select->fetch();
    $now = time();
    if (!$row || (int)$row['due_at'] > $now) return false;

    // Claim before sending so a request and the retry worker do not send together.
    $attempt = (int)$row['attempts'] + 1;
    $due = $now + min(3600, 120 * (2 ** min($attempt - 1, 5)));
    $claim = $pdo->prepare('UPDATE trade_report_notifications SET due_at = ?, attempts = ?
        WHERE reporter_id = ? AND listing_token = ? AND attempts = ?');
    $claim->execute([$due, $attempt, $uid, $token, $row['attempts']]);
    if (!$claim->rowCount()) return false;

    $sent = send_trade_report_mail("募集ID: {$token}\n募集者ID: {$row['listing_owner_id']}\n通報者ID: {$uid}\n\n通報理由\n{$row['reason']}");
    if (!$sent) return false;
    $pdo->beginTransaction();
    $pdo->prepare('UPDATE trade_reports SET mail_sent = 1 WHERE reporter_id = ? AND listing_token = ?')
        ->execute([$uid, $token]);
    $pdo->prepare('DELETE FROM trade_report_notifications WHERE reporter_id = ? AND listing_token = ?')
        ->execute([$uid, $token]);
    $pdo->commit();
    return true;
}

function report_trade(PDO $pdo, int $uid, array $body, string $today): never {
    $token = $body['token'] ?? '';
    $reason = trade_text($body, 'reason', 600);
    if (!is_string($token) || !preg_match('/^[a-f0-9]{32}$/D', $token) || $reason === '') {
        json_out(['error' => 'invalid_trade_report'], 400);
    }

    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $existing = $pdo->prepare('SELECT mail_sent FROM trade_reports WHERE reporter_id = ? AND listing_token = ?');
    $existing->execute([$uid, $token]);
    $sent = $existing->fetchColumn();
    if ($sent !== false) {
        $pdo->commit();
        json_out(['ok' => true, 'already_reported' => true, 'mail_sent' => (bool)$sent]);
    }
    $listing = $pdo->prepare('SELECT user_id, payload FROM trade_listings WHERE token = ? AND (live_date IS NULL OR live_date >= ?)');
    $listing->execute([$token, $today]);
    $target = $listing->fetch();
    if (!$target || (int)$target['user_id'] === $uid || !empty(json_decode($target['payload'], true, 512, JSON_THROW_ON_ERROR)['paused'])) {
        $pdo->rollBack();
        json_out(['error' => 'trade_report_unavailable'], 404);
    }
    $count = $pdo->prepare('SELECT COUNT(*) FROM trade_reports WHERE reporter_id = ? AND created_at >= ?');
    $count->execute([$uid, time() - 3600]);
    if ((int)$count->fetchColumn() >= 5) {
        $pdo->rollBack();
        json_out(['error' => 'rate_limited'], 429);
    }

    $pdo->prepare('INSERT INTO trade_reports (reporter_id, listing_token, listing_owner_id, reason, created_at)
        VALUES (?, ?, ?, ?, ?)')->execute([$uid, $token, $target['user_id'], $reason, time()]);
    $pdo->prepare('INSERT INTO trade_report_notifications (reporter_id, listing_token, due_at) VALUES (?, ?, ?)')
        ->execute([$uid, $token, time()]);
    $pdo->commit();

    $sent = deliver_trade_report($pdo, $uid, $token);
    json_out(['ok' => true, 'mail_sent' => $sent]);
}
