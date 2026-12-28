<?php
declare(strict_types=1);

// Never join private conversation tables or expose account IDs in public results.
function listing_comment_counts(PDO $pdo, array $tokens): array {
    $counts = [];
    foreach (array_chunk($tokens, 500) as $chunk) {
        $marks = implode(',', array_fill(0, count($chunk), '?'));
        $stmt = $pdo->prepare("SELECT listing_token, COUNT(*) FROM trade_public_comments
                               WHERE listing_token IN ($marks) GROUP BY listing_token");
        $stmt->execute($chunk);
        $counts += $stmt->fetchAll(PDO::FETCH_KEY_PAIR);
    }
    return $counts;
}

function listing_comments(PDO $pdo, ?int $uid, array $input, string $today, string $action): never {
    $token = trade_text($input, 'token', 32);
    if (!preg_match('/^[a-f0-9]{32}$/D', $token)) json_out(['error' => 'invalid_trade'], 400);
    if ($action !== 'read' && !$uid) json_out(['error' => 'unauthorized'], 401);
    if (in_array($action, ['comment_delete', 'comment_report'], true)) {
        $id = trade_text($input, 'id', 24);
        if (!preg_match('/^[a-f0-9]{24}$/D', $id)) json_out(['error' => 'invalid_trade'], 400);
    }
    if ($action === 'comment_report') {
        require_once __DIR__ . '/trade-comment-report.php';
        ensure_comment_report_table($pdo);
    }
    require_once __DIR__ . '/trade-plans.php';
    ensure_trade_plans_table($pdo);
    $pdo->beginTransaction();
    $lock = $action !== 'read' && $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? ' FOR UPDATE' : '';
    $query = $pdo->prepare('SELECT * FROM trade_listings WHERE token = ? AND (live_date IS NULL OR live_date >= ?)' . $lock);
    $query->execute([$token, $today]);
    $row = $query->fetch();
    $listing = $row ? trade_listing($row) : null;
    if (!$listing || $listing['paused'] || $listing['visibility'] !== 'public') json_out(['error' => 'not_found'], 404);
    $owner = (int)$row['user_id'];
    if ($uid !== $owner && ($action === 'read' || $action === 'comment_add')) {
        $visible = listing_with_plans($listing, plans_commitments_map($pdo, [$owner])[$owner] ?? []);
        if (!$visible['give'] && !$visible['want']) json_out(['error' => 'not_found'], 404);
    }
    $open = $listing['accept_comments'];
    if ($action === 'comment_report') report_listing_comment($pdo, $uid, $input, $token, $id);
    if ($action === 'comment_delete') {
        $delete = $pdo->prepare('DELETE FROM trade_public_comments WHERE listing_token = ? AND id = ?' . ($uid === $owner ? '' : ' AND user_id = ?'));
        $delete->execute($uid === $owner ? [$token, $id] : [$token, $id, $uid]);
        if (!$delete->rowCount()) json_out(['error' => 'not_found'], 404);
    }
    $author = $uid === $owner ? '募集主' : '参加者';
    if ($uid) {
        $previous = $pdo->prepare('SELECT author, created_at FROM trade_public_comments
                                   WHERE listing_token = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1');
        $previous->execute([$token, $uid]);
        $last = $previous->fetch();
        if ($last) $author = $last['author'];
    }
    if ($action === 'comment_add') {
        if (!$open) json_out(['error' => 'closed'], 403);
        $parentId = $input['parent_id'] ?? null;
        if ($parentId !== null) {
            if (!is_string($parentId) || !preg_match('/^[a-f0-9]{24}$/D', $parentId)) json_out(['error' => 'invalid_trade'], 400);
            $parent = $pdo->prepare('SELECT id FROM trade_public_comments WHERE listing_token = ? AND id = ?' . $lock);
            $parent->execute([$token, $parentId]);
            if (!$parent->fetchColumn()) json_out(['error' => 'parent_missing'], 404);
        }
        $text = trade_text($input, 'text', 400);
        if (!preg_match('/[^\s\p{Z}\p{C}]/u', $text)) json_out(['error' => 'invalid_trade'], 400);
        $now = gettimeofday();
        if ($last && (int)$last['created_at'] > $now['sec'] - 5) json_out(['error' => 'rate_limit'], 429);
        if (!$last && $uid !== $owner) $author .= ' ' . bin2hex(random_bytes(3));
        // The cursor sorts by (created_at, id). Use the fraction of the same second
        // before the random suffix so a fast reply sorts above its question.
        $id = sprintf('%06x', $now['usec']) . bin2hex(random_bytes(9));
        $pdo->prepare('INSERT INTO trade_public_comments (listing_token,id,user_id,author,body,created_at) VALUES (?,?,?,?,?,?)')
            ->execute([$token, $id, $uid, $author, $text, $now['sec']]);
        if ($parentId !== null) {
            $pdo->prepare('INSERT INTO trade_comment_replies (comment_id, parent_id) VALUES (?, ?)')
                ->execute([$id, $parentId]);
        }
    }

    // A stable cursor avoids duplicate entries when someone posts while older pages load.
    $before = $action === 'read' ? trade_text($input, 'before', 36) : '';
    $sql = 'SELECT c.*, r.parent_id, p.id AS parent_exists, p.author AS parent_author
            FROM trade_public_comments c
            LEFT JOIN trade_comment_replies r ON r.comment_id = c.id
            LEFT JOIN trade_public_comments p ON p.listing_token = c.listing_token AND p.id = r.parent_id
            WHERE c.listing_token = ?';
    $params = [$token];
    if ($before !== '') {
        if (!preg_match('/^(\d{1,11}):([a-f0-9]{24})$/D', $before, $parts)) json_out(['error' => 'invalid_trade'], 400);
        $sql .= ' AND (c.created_at < ? OR (c.created_at = ? AND c.id < ?))';
        array_push($params, $parts[1], $parts[1], $parts[2]);
    }
    $query = $pdo->prepare($sql . ' ORDER BY c.created_at DESC, c.id DESC LIMIT 51');
    $query->execute($params);
    $comments = [];
    foreach ($query as $comment) {
        $mine = $uid === (int)$comment['user_id'];
        $comments[] = ['id' => $comment['id'], 'author' => $comment['author'], 'mine' => $mine,
            'parent_id' => $comment['parent_id'], 'parent_author' => $comment['parent_author'],
            'parent_deleted' => $comment['parent_id'] !== null && $comment['parent_exists'] === null,
            'removable' => $mine || $uid === $owner, 'text' => $comment['body'], 'at' => (int)$comment['created_at']];
    }
    $total = (int)(listing_comment_counts($pdo, [$token])[$token] ?? 0);
    $pdo->commit();
    $next = null;
    if (count($comments) > 50) {
        array_pop($comments);
        $tail = end($comments);
        $next = $tail['at'] . ':' . $tail['id'];
    }
    json_out(compact('open', 'comments', 'author', 'next', 'total'));
}
