<?php
declare(strict_types=1);

const TRADE_REVIEW_WINDOW = 30 * 86400;
const TRADE_REVIEW_BLIND_WINDOW = 7 * 86400;
const TRADE_REVIEW_DAILY_LIMIT = 10;

/** Ratings are public aggregates; thank-you text is sent through the existing private chat instead. */
function ensure_trade_reviews_table(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    $pdo->exec('CREATE TABLE IF NOT EXISTS trade_reviews (
        exchange_token CHAR(32) NOT NULL,
        reviewer_id BIGINT NOT NULL,
        recipient_id BIGINT NOT NULL,
        rating SMALLINT NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (exchange_token, reviewer_id)
    )');
    try { $pdo->exec('CREATE INDEX trade_reviews_recipient ON trade_reviews (recipient_id, created_at)'); } catch (Throwable $e) { /* already exists */ }
}

/** Aggregate ratings by recipient after both sides rate or seven days pass (double-blind release). */
function trade_review_summaries(PDO $pdo, array $userIds): array {
    $userIds = array_values(array_unique(array_filter(array_map('intval', $userIds), static fn($id) => $id > 0)));
    if (!$userIds) return [];
    ensure_trade_reviews_table($pdo);
    $summary = [];
    foreach (array_chunk($userIds, 500) as $chunk) {
        $placeholders = implode(', ', array_fill(0, count($chunk), '?'));
        $stmt = $pdo->prepare("SELECT r.recipient_id, AVG(r.rating) AS average, COUNT(*) AS count
            FROM trade_reviews r JOIN trade_exchanges e ON e.token = r.exchange_token
            WHERE r.recipient_id IN ($placeholders)
              AND (e.completed_at <= ? OR EXISTS (
                  SELECT 1 FROM trade_reviews other
                  WHERE other.exchange_token = r.exchange_token AND other.reviewer_id = r.recipient_id
              ))
            GROUP BY r.recipient_id");
        $stmt->execute([...$chunk, time() - TRADE_REVIEW_BLIND_WINDOW]);
        foreach ($stmt->fetchAll() as $row) {
            $summary[(int)$row['recipient_id']] = [
                'average' => round((float)$row['average'], 1),
                'count' => (int)$row['count'],
            ];
        }
    }
    return $summary;
}

/** Add only the current participant's own review state to completed history rows. */
function trade_review_history(PDO $pdo, array $rows, int $uid): array {
    ensure_trade_reviews_table($pdo);
    if (!$rows) return [];
    $tokens = array_values(array_unique(array_map(static fn($row) => (string)$row['token'], $rows)));
    $placeholders = implode(', ', array_fill(0, count($tokens), '?'));
    $stmt = $pdo->prepare("SELECT exchange_token FROM trade_reviews WHERE reviewer_id = ? AND exchange_token IN ($placeholders)");
    $stmt->execute([$uid, ...$tokens]);
    $reviewed = array_fill_keys($stmt->fetchAll(PDO::FETCH_COLUMN), true);
    $now = time();
    return array_map(static function (array $row) use ($pdo, $uid, $reviewed, $now): array {
        $token = (string)$row['token'];
        // 相手が決まっていない交換（自分だけで完了）は評価する相手がいない
        $isParticipant = ($row['partner_id'] ?? null) !== null
            && ((int)$row['owner_id'] === $uid || (int)$row['partner_id'] === $uid);
        $completedAt = (int)($row['completed_at'] ?? 0);
        $done = isset($reviewed[$token]);
        $exchange = public_exchange($row, $uid, $pdo);
        $exchange['review'] = [
            'completed' => $done,
            'can_submit' => $isParticipant && !$done && $completedAt > 0 && $completedAt >= $now - TRADE_REVIEW_WINDOW,
            'expired' => $isParticipant && !$done && $completedAt > 0 && $completedAt < $now - TRADE_REVIEW_WINDOW,
        ];
        return $exchange;
    }, $rows);
}

function submit_trade_review(PDO $pdo, int $uid, array $body): never {
    ensure_trade_reviews_table($pdo);
    $token = $body['exchange'] ?? null;
    $rating = $body['rating'] ?? null;
    if (!is_string($token) || !preg_match('/^[a-f0-9]{32}$/D', $token)
        || !is_int($rating) || $rating < 1 || $rating > 5) {
        json_out(['error' => 'invalid_trade_review'], 400);
    }

    $sql = 'SELECT owner_id, partner_id, completed_at FROM trade_exchanges WHERE token = ?';
    if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') $sql .= ' FOR UPDATE';
    $pdo->beginTransaction();
    $stmt = $pdo->prepare($sql);
    $stmt->execute([$token]);
    $exchange = $stmt->fetch();
    if (!$exchange || $exchange['completed_at'] === null || $exchange['partner_id'] === null) {
        $pdo->rollBack();
        json_out(['error' => 'trade_review_unavailable'], 404);
    }
    $owner = (int)$exchange['owner_id'];
    $partner = (int)$exchange['partner_id'];
    if (!in_array($uid, [$owner, $partner], true) || $owner === $partner) {
        $pdo->rollBack();
        json_out(['error' => 'trade_review_unavailable'], 404);
    }
    $now = time();
    if ((int)$exchange['completed_at'] < $now - TRADE_REVIEW_WINDOW) {
        $pdo->rollBack();
        json_out(['error' => 'trade_review_expired'], 410);
    }
    $existing = $pdo->prepare('SELECT 1 FROM trade_reviews WHERE exchange_token = ? AND reviewer_id = ?');
    $existing->execute([$token, $uid]);
    if ($existing->fetchColumn()) {
        $pdo->rollBack();
        json_out(['error' => 'trade_review_exists'], 409);
    }
    $recent = $pdo->prepare('SELECT COUNT(*) FROM trade_reviews WHERE reviewer_id = ? AND created_at >= ?');
    $recent->execute([$uid, $now - 86400]);
    if ((int)$recent->fetchColumn() >= TRADE_REVIEW_DAILY_LIMIT) {
        $pdo->rollBack();
        header('Retry-After: 3600');
        json_out(['error' => 'rate_limited'], 429);
    }
    $recipient = $owner === $uid ? $partner : $owner;
    try {
        $pdo->prepare('INSERT INTO trade_reviews (exchange_token, reviewer_id, recipient_id, rating, created_at) VALUES (?, ?, ?, ?, ?)')
            ->execute([$token, $uid, $recipient, $rating, $now]);
    } catch (PDOException $error) {
        $pdo->rollBack();
        if ((string)$error->getCode() === '23000') json_out(['error' => 'trade_review_exists'], 409);
        throw $error;
    }
    $pdo->commit();
    json_out(['ok' => true, 'reviewed' => true]);
}
