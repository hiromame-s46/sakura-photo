<?php
declare(strict_types=1);

// Called only after admin.php has checked the signed-in account.
function photos_admin_setup(PDO $db): void {
    require_once __DIR__ . '/trade-comment-report.php';
    ensure_comment_report_table($db);
    photo_invite_only();
    admin_query("UPDATE photo_appeals SET decision='expired',reviewed_at=? WHERE decision IS NULL AND expires_at<=?",[time(),time()]);
    $id = $db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? 'BIGINT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $db->exec("CREATE TABLE IF NOT EXISTS photo_admin_log (
        id $id, actor_id BIGINT NOT NULL, user_id BIGINT,
        report_key VARCHAR(100), operation VARCHAR(20) NOT NULL,
        reason TEXT NOT NULL, created_at BIGINT NOT NULL
    )");
}

function admin_query(string $sql, array $params = []): PDOStatement {
    $stmt = db()->prepare($sql);
    $stmt->execute($params);
    return $stmt;
}

/** アカウントID・ログインID・表示名（開発用のローカル DB には表示名が無い） */
function admin_account_columns(): array {
    return account_mode()
        ? [satellite_security_db(), 'SELECT id, username, display_name FROM buddies_account']
        : [db(), 'SELECT id, username, NULL AS display_name FROM users'];
}

function admin_account(int $id, string $username = ''): ?array {
    [$pdo, $select] = admin_account_columns();
    $field = $id ? 'id' : 'username';
    $query = $pdo->prepare("$select WHERE $field = ? LIMIT 1");
    $query->execute([$id ?: $username]);
    return $query->fetch(PDO::FETCH_ASSOC) ?: null;
}

/** 一覧に出すアカウントをまとめて引く（id => [username, display_name]） */
function admin_accounts(array $ids): array {
    $ids = array_values(array_unique(array_filter(array_map('intval', $ids), static fn($id) => $id > 0)));
    if (!$ids) return [];
    [$pdo, $select] = admin_account_columns();
    $query = $pdo->prepare("$select WHERE id IN (" . implode(',', array_fill(0, count($ids), '?')) . ')');
    $query->execute($ids);
    $accounts = [];
    foreach ($query->fetchAll(PDO::FETCH_ASSOC) as $row) $accounts[(int)$row['id']] = $row;
    return $accounts;
}

// Match each report to its last decision. The two existing inboxes keep their original keys.
function admin_reports_sql(): string {
    $key = db()->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? "CONCAT('listing:', reporter_id, ':', listing_token)"
        : "'listing:' || reporter_id || ':' || listing_token";
    $chat = db()->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql' ? "CONCAT('chat:', id)" : "'chat:' || id";
    return " FROM (
        SELECT $key AS report_key, 'listing' AS kind, listing_token AS target, reporter_id,
            listing_owner_id AS reported_id, reason, created_at, mail_sent, NULL AS excerpt FROM trade_reports
        UNION ALL
        SELECT $chat, kind, target, reporter_id, reported_id, reason, created_at, mail_sent, excerpt FROM trade_chat_reports
    ) r LEFT JOIN photo_admin_log decision ON decision.id =
        (SELECT MAX(l.id) FROM photo_admin_log l WHERE l.report_key = r.report_key)";
}

function admin_pause_listing(int $uid, ?int $expectedRevision = null, string $expectedToken = ''): void {
    $row = admin_query('SELECT token, revision, payload FROM trade_listings WHERE user_id = ?', [$uid])->fetch();
    if ($expectedRevision !== null && (!$row || $expectedRevision !== (int)$row['revision'] || $row['token'] !== $expectedToken)) {
        throw new DomainException('募集が変わりました。内容を確認し直してください。');
    }
    if (!$row) return;
    $data = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    if (!empty($data['paused'])) return;
    $data['paused'] = true;
    $update = admin_query('UPDATE trade_listings SET payload = ?, revision = revision + 1, updated_at = ?
        WHERE user_id = ? AND token = ? AND revision = ?',
        [json_encode($data, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE), time(), $uid, $row['token'], $row['revision']]);
    if (!$update->rowCount()) throw new DomainException('募集が更新されました。もう一度確認してください。');
}

function admin_apply(int $actor, array $input): void {
    $op = $input['op'] ?? '';
    $invite = in_array($op, ['private','public','issue','revoke'], true);
    $reason = $invite ? $op : trim((string)($input['reason'] ?? ''));
    if ($reason === '' || mb_strlen($reason) > 500) throw new DomainException('理由を1〜500文字で入力してください。');
    $key = null;
    $db = db();
    $db->beginTransaction();
    try {
        if ($invite) {
            $uid = null;
            $reason = admin_invitation($op,$input);
        } elseif (in_array($op,['accept','reject'],true)) {
            $uid = admin_review_appeal($op,$input);
        } elseif (in_array($op, ['resolve', 'reopen'], true)) {
            $key = (string)($input['report'] ?? '');
            $row = admin_query('SELECT r.reported_id, r.kind, r.target, decision.operation' . admin_reports_sql() . ' WHERE r.report_key = ?', [$key])->fetch();
            if (!$row || ($row['operation'] === 'resolve') !== ($op === 'reopen')) throw new DomainException('通報の状態が変わりました。');
            $uid = $row['reported_id'];
            // Use the immutable report target. Never accept a comment ID from the form.
            if ($op === 'resolve' && $row['kind'] === 'comment' && ($input['remove_comment'] ?? '') === 'yes') {
                $deleted = admin_query('DELETE FROM trade_public_comments WHERE id = ? AND user_id = ?', [$row['target'], $uid]);
                $reason = ($deleted->rowCount() ? '【公開コメントを削除】' : '【公開コメントは削除済み】') . $reason;
            }
        } else {
            $uid = filter_var($input['uid'] ?? null, FILTER_VALIDATE_INT, ['options'=>['min_range'=>2]]);
            if (!$uid || ($input['confirm'] ?? '') !== 'yes' || !admin_account($uid)) throw new DomainException('対象と操作を確認してください。');
            $last = admin_query('SELECT MAX(id) FROM photo_admin_log WHERE user_id = ? AND report_key IS NULL', [$uid])->fetchColumn();
            if ((int)$last !== (int)($input['version'] ?? -1)) throw new DomainException('他の操作が行われました。再読み込みしてください。');
            if ($op === 'suspend') {
                $duration = (string)($input['duration'] ?? '');
                if (!in_array($duration,['1','3','7','14','30','90','permanent'],true)) throw new DomainException('停止期間を選んでください。');
                $notice = admin_public_text($input,'notice');
                $now = time();
                $end = $duration === 'permanent' ? null : $now + (int)$duration*86400;
                admin_query('DELETE FROM photo_suspensions WHERE user_id=? AND expires_at<=?',[$uid,$now]);
                if (photo_active_ban($uid)) throw new DomainException('すでに停止中です。');
                admin_query('INSERT INTO photo_suspensions (user_id,reason,created_at,case_id,expires_at,notice) VALUES (?,?,?,?,?,?)',
                    [$uid,$reason,$now,bin2hex(random_bytes(16)),$end,$notice]);
                $reason = ($end ? $duration.'日間' : '永久').'／本人への理由：'.$notice.'／メモ：'.$reason;
                admin_pause_listing($uid);
                admin_query('UPDATE trade_exchanges SET expires_at = 0 WHERE completed_at IS NULL AND (owner_id = ? OR partner_id = ?)', [$uid, $uid]);
            } elseif ($op === 'restore') {
                $ban = photo_active_ban($uid);
                if (!$ban) throw new DomainException('すでに停止期間が終了しています。');
                admin_query("UPDATE photo_appeals SET decision='accept', reply='利用制限を解除しました。', reviewed_at=? WHERE case_id=? AND decision IS NULL", [time(),$ban['case_id']]);
                if (!admin_query('DELETE FROM photo_suspensions WHERE user_id = ? AND case_id=?', [$uid,$ban['case_id']])->rowCount()) throw new DomainException('すでに解除されています。');
            } elseif ($op === 'notice') {
                $notice = admin_public_text($input,'notice');
                if (!admin_query('UPDATE photo_suspensions SET notice=? WHERE user_id=? AND notice IS NULL',[$notice,$uid])->rowCount()) throw new DomainException('理由はすでに登録されています。');
            } elseif ($op === 'pause') {
                admin_pause_listing($uid, (int)($input['revision'] ?? 0), (string)($input['token'] ?? ''));
            } else {
                throw new DomainException('操作を選んでください。');
            }
        }
        admin_query('INSERT INTO photo_admin_log (actor_id,user_id,report_key,operation,reason,created_at) VALUES (?,?,?,?,?,?)',
            [$actor, $uid, $key, $op, $reason, time()]);
        $db->commit();
    } catch (Throwable $error) {
        if ($db->inTransaction()) $db->rollBack();
        throw $error;
    }
}

// A completed QR exchange stores both sides once. Count each transferred copy once.
function admin_flow(string $search, string $sort, int $page): array {
    $counts = [];
    $blank = ['held'=>0, 'owners'=>0, 'give'=>0, 'want'=>0, 'moved'=>0];
    foreach (admin_query('SELECT catalog_id, SUM(quantity) AS total, COUNT(DISTINCT user_id) AS owners FROM holdings WHERE quantity > 0 GROUP BY catalog_id') as $row) {
        $counts[(int)$row['catalog_id']] = ['held'=>(int)$row['total'], 'owners'=>(int)$row['owners']] + $blank;
    }
    $active = $completed = 0;
    foreach (['listing','exchange'] as $type) {
        $rows = $type === 'listing'
            ? admin_query('SELECT payload FROM trade_listings WHERE live_date IS NULL OR live_date >= ?', [date('Y-m-d')])
            : admin_query('SELECT payload FROM trade_exchanges WHERE completed_at >= ?', [time() - 30 * 86400]);
        foreach ($rows as $row) {
            $payload = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
            if ($type === 'listing') {
                if (!empty($payload['paused'])) continue;
                $active++;
            } else $completed++;
            foreach (['give','want'] as $side) {
                foreach ($payload[$side] ?? [] as $card) {
                    $id = (int)$card['catalog_id'];
                    $counts[$id] ??= $blank;
                    $counts[$id][$type === 'listing' ? $side : 'moved'] += (int)$card['quantity'];
                }
            }
        }
    }
    $held = array_sum(array_column($counts, 'held'));
    $moved = array_sum(array_column($counts, 'moved'));
    if ($search !== '') {
        $query = catalog_db()->prepare('SELECT c.id FROM photos_catalog c JOIN photos_members m ON m.id=c.member_id
            JOIN photos_kinds k ON k.id=c.kind_id WHERE m.name LIKE ? OR k.name LIKE ? OR c.pose LIKE ?');
        $query->execute(array_fill(0, 3, "%$search%"));
        $counts = array_intersect_key($counts, array_flip($query->fetchAll(PDO::FETCH_COLUMN)));
    }
    ksort($counts);
    uasort($counts, static fn($a,$b) => $b[$sort] <=> $a[$sort]);
    $total = count($counts);
    $counts = array_slice($counts, ($page-1)*30, 30, true);
    $details = catalog_details(array_keys($counts));
    return compact('held','active','completed','moved','counts','total','details');
}

function admin_public_text(array $input, string $field): string {
    $text = trim((string)($input[$field] ?? ''));
    if ($text === '' || mb_strlen($text)>500) throw new DomainException('本人に伝える内容を1〜500文字で入力してください。');
    return $text;
}

function admin_review_appeal(string $op, array $input): int {
    $case = (string)($input['case_id'] ?? '');
    $reply = admin_public_text($input, 'reply');
    $now = time();
    $row = admin_query('SELECT a.user_id FROM photo_appeals a JOIN photo_suspensions s
        ON s.case_id=a.case_id AND s.user_id=a.user_id WHERE a.case_id=? AND a.decision IS NULL
        AND (s.expires_at IS NULL OR s.expires_at>?)',[$case,$now])->fetch();
    if (!$row || ($input['confirm'] ?? '') !== 'yes') throw new DomainException('審査対象が変わったか、確認が必要です。');
    $uid = (int)$row['user_id'];
    $update = admin_query('UPDATE photo_appeals SET decision=?,reply=?,reviewed_at=? WHERE case_id=? AND decision IS NULL',[$op,$reply,$now,$case]);
    if (!$update->rowCount()) throw new DomainException('すでに審査済みです。');
    if ($op === 'accept' && !admin_query('DELETE FROM photo_suspensions WHERE case_id=? AND user_id=?',[$case,$uid])->rowCount()) {
        throw new DomainException('停止の状態が変わりました。');
    }
    return $uid;
}

function admin_invitation(string $op, array $input): string {
    if ($op === 'issue') {
        $code = strtoupper(bin2hex(random_bytes(12)));
        admin_query('INSERT INTO photo_invitations (code_hash,suffix,created_at,expires_at) VALUES (?,?,?,?)',
            [hash('sha256',$code),substr($code,-4),time(),time()+7*86400]);
        $_SESSION['photo_new_code'] = implode('-',str_split($code,4));
        return '末尾 '.substr($code,-4);
    }
    if (($input['confirm'] ?? '') !== 'yes') throw new DomainException('変更内容を確認してください。');
    if ($op === 'revoke') {
        $hash = (string)($input['hash'] ?? '');
        $suffix = admin_query('SELECT suffix FROM photo_invitations WHERE code_hash=?',[$hash])->fetchColumn();
        if (!admin_query('UPDATE photo_invitations SET revoked_at=? WHERE code_hash=? AND used_by IS NULL AND revoked_at IS NULL AND expires_at>?',[time(),$hash,time()])->rowCount()) {
            throw new DomainException('このコードは無効にできません。');
        }
        return '末尾 '.$suffix;
    }
    $mode = $op === 'private' ? 1 : 0;
    if (!admin_query('UPDATE photo_access_settings SET invite_only=? WHERE id=1 AND invite_only<>?',[$mode,$mode])->rowCount()) {
        throw new DomainException('公開範囲はすでに変更されています。');
    }
    return $mode ? '招待制' : '一般公開';
}
