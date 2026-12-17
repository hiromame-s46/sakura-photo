<?php
declare(strict_types=1);

/**
 * メッセージ（募集への相談と、交換の相手との会話）。
 * ログインすればどの端末でも必ず読めるよう、利用者ごとの鍵（ECDH P-256）はサーバーが作り、
 * 秘密鍵はサーバーの秘密（CHAT_KEY_SECRET）で AES-256-GCM により暗号化して保管する。
 * ログインした本人にだけ秘密鍵を渡し（action=chat_private）、本文は端末で暗号化・復号する。
 * データベースに残るのは暗号文だけで、データベースだけが漏れても読めない（サーバーの秘密は別に置く）。
 * 会話は「募集 token × 相談した人」で 1 本。募集を終了しても会話は 30 日残る。
 * 会話の削除は自分の側だけ（*_cleared までのメッセージを見せず、*_hidden で一覧から外す）。
 * 相手の履歴は消さない。双方の復元期限が過ぎた分の暗号文だけをサーバーから消す。
 */

const TRADE_THREAD_MAX_CT = 8000;  // 交換予定の提案（写真名つき）も入るように。手入力の本文は 500 文字まで
const TRADE_THREAD_PER_MINUTE = 20;
const TRADE_THREAD_NEW_PER_DAY = 30;
const THREAD_RESTORE_WINDOW = 7 * 86400;
const TRADE_THREAD_KEEP = 30 * 86400;
const THREAD_EXCHANGE_KEEP = 6 * 3600;    // 交換の期限（完了）から、会話に「交換中」と交換画面への入口を出す間
const THREAD_EXCHANGE_THANKS = 30 * 86400; // 完了した交換の相手に、評価とお礼のメッセージを送れる期間

function ensure_trade_thread_tables(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    $mysql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
    $id = $mysql ? 'BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $pdo->exec('CREATE TABLE IF NOT EXISTS trade_chat_keys (
        user_id BIGINT NOT NULL PRIMARY KEY,
        pub VARCHAR(100) NOT NULL,
        wrapped TEXT,
        sealed TEXT,
        updated_at BIGINT NOT NULL
    )');
    // sealed: サーバーの秘密で暗号化した秘密鍵（PKCS#8）。先行版のテーブルには無いので足す
    try { $pdo->exec('ALTER TABLE trade_chat_keys ADD COLUMN sealed TEXT'); } catch (Throwable $e) { /* 既にある */ }
    $pdo->exec("CREATE TABLE IF NOT EXISTS trade_threads (
        id $id,
        listing_token CHAR(32) NOT NULL,
        owner_id BIGINT NOT NULL,
        guest_id BIGINT NOT NULL,
        owner_alias VARCHAR(30) NOT NULL,
        guest_alias VARCHAR(30) NOT NULL,
        owner_read BIGINT NOT NULL DEFAULT 0,
        guest_read BIGINT NOT NULL DEFAULT 0,
        blocked_by BIGINT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
    )");
    $pdo->exec("CREATE TABLE IF NOT EXISTS trade_thread_messages (
        id $id,
        thread_id BIGINT NOT NULL,
        sender_id BIGINT NOT NULL,
        spub VARCHAR(100) NOT NULL,
        rpub VARCHAR(100) NOT NULL,
        iv VARCHAR(24) NOT NULL,
        ct TEXT NOT NULL,
        created_at BIGINT NOT NULL
    )");
    // 交換（QR・8桁コード）の会話も、その相手との会話にまとめる。いま結びついている交換を覚えておく
    try { $pdo->exec('ALTER TABLE trade_threads ADD COLUMN exchange_token CHAR(32)'); } catch (Throwable $e) { /* 既にある */ }
    // 自分の側で消した会話: どのメッセージまで消したか（*_cleared）と、一覧から外しているか（*_hidden）
    $pdo->exec('CREATE TABLE IF NOT EXISTS trade_thread_deletions (
        thread_id BIGINT NOT NULL, user_id BIGINT NOT NULL,
        previous_clear BIGINT NOT NULL, expires_at BIGINT NOT NULL,
        PRIMARY KEY (thread_id, user_id, expires_at)
    )');
    foreach (['owner_restored BIGINT NOT NULL DEFAULT 0', 'guest_restored BIGINT NOT NULL DEFAULT 0',
        'owner_cleared BIGINT NOT NULL DEFAULT 0', 'guest_cleared BIGINT NOT NULL DEFAULT 0',
        'owner_hidden SMALLINT NOT NULL DEFAULT 0', 'guest_hidden SMALLINT NOT NULL DEFAULT 0'] as $column) {
        try { $pdo->exec('ALTER TABLE trade_threads ADD COLUMN ' . $column); } catch (Throwable $e) { /* 既にある */ }
    }
    // メッセージの編集（送信後15分まで）とリアクション。changed_at は相手の端末へ変更を届けるための目印
    foreach (['edited_at BIGINT', 'changed_at BIGINT NOT NULL DEFAULT 0'] as $column) {
        try { $pdo->exec('ALTER TABLE trade_thread_messages ADD COLUMN ' . $column); } catch (Throwable $e) { /* 既にある */ }
    }
    $pdo->exec('CREATE TABLE IF NOT EXISTS trade_thread_reactions (
        message_id BIGINT NOT NULL,
        user_id BIGINT NOT NULL,
        emoji VARCHAR(16) NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (message_id, user_id)
    )');
    foreach ([
        'CREATE INDEX trade_thread_messages_changed ON trade_thread_messages (thread_id, changed_at)',
        'CREATE UNIQUE INDEX trade_threads_pair ON trade_threads (listing_token, guest_id)',
        'CREATE INDEX trade_threads_owner ON trade_threads (owner_id, updated_at)',
        'CREATE INDEX trade_threads_guest ON trade_threads (guest_id, updated_at)',
        'CREATE INDEX trade_thread_messages_thread ON trade_thread_messages (thread_id, id)',
    ] as $sql) {
        try { $pdo->exec($sql); } catch (Throwable $e) { /* 既にある */ }
    }
}

function thread_pub($value): string {
    // 非圧縮の P-256 公開鍵（65 バイト）を base64url にしたもの
    if (!is_string($value) || !preg_match('/^[A-Za-z0-9_-]{87}$/D', $value)) json_out(['error' => 'invalid_chat'], 400);
    return $value;
}

// 旧形式は履歴の読み取り専用。本文の認証タグは受信端末で検証する。
function chat_envelope(array $body, int $limit): array {
    $iv = $body['iv'] ?? null;
    $ct = $body['ct'] ?? null;
    if (!is_string($iv) || !preg_match('/^[A-Za-z0-9_-]{16}$/D', $iv)
        || !is_string($ct) || strlen($ct) > $limit) json_out(['error'=>'invalid_chat'], 400);
    if (!str_starts_with($ct, 'v2.')) json_out(['error'=>'chat_update_required'], 409);
    if (!preg_match('/^v2\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]+)$/D', $ct, $parts)) {
        json_out(['error'=>'invalid_chat'], 400);
    }
    foreach ([$parts[1], $parts[2]] as $part) {
        $raw = base64_decode(strtr($part, '-_', '+/'), true);
        if ($raw === false || rtrim(strtr(base64_encode($raw), '+/', '-_'), '=') !== $part) {
            json_out(['error'=>'invalid_chat'], 400);
        }
    }
    $length = strlen($raw) - 16;
    if ($length < 128 || $length % 128 !== 0) json_out(['error'=>'invalid_chat'], 400);
    return [$iv, $ct];
}

/** 秘密鍵を暗号化するサーバーの秘密（32 バイト）。.env の CHAT_KEY_SECRET（base64）、無ければ .data に作る */
function chat_key_secret(): string {
    static $secret = null;
    if ($secret !== null) return $secret;
    $env = env('CHAT_KEY_SECRET');
    if ($env !== '') {
        $raw = base64_decode($env, true);
        if ($raw !== false && strlen($raw) === 32) return $secret = $raw;
        error_log('[photos chat] CHAT_KEY_SECRET must be 32 bytes in base64');
        json_out(['error' => 'server_error'], 500);
    }
    $file = app_root() . '/.data/chat-key.secret';
    if (is_file($file)) {
        $raw = base64_decode(trim((string)file_get_contents($file)), true);
        if ($raw !== false && strlen($raw) === 32) return $secret = $raw;
    }
    // 既存の鍵を復号できない状態で新しいマスター鍵を作らない。
    if (db()->query('SELECT 1 FROM trade_chat_keys WHERE sealed IS NOT NULL LIMIT 1')->fetchColumn()) {
        json_out(['error'=>'chat_key_unavailable'], 503);
    }
    $raw = random_bytes(32);
    if (!is_dir(dirname($file))) @mkdir(dirname($file), 0700, true);
    // 同時に作られたときに別の値で上書きしないよう、無いときだけ作る
    $handle = @fopen($file, 'x');
    if ($handle === false) {
        $existing = is_file($file) ? base64_decode(trim((string)file_get_contents($file)), true) : false;
        if ($existing !== false && strlen($existing) === 32) return $secret = $existing;
        error_log('[photos chat] cannot create chat-key.secret');
        json_out(['error' => 'server_error'], 500);
    }
    $encoded = base64_encode($raw);
    $ok = chmod($file, 0600) && fwrite($handle, $encoded) === strlen($encoded) && fflush($handle);
    fclose($handle);
    if (!$ok) {
        // 書きかけのファイルを残すと、以後ずっと鍵を作り直せなくなる
        @unlink($file);
        error_log('[photos chat] cannot write chat-key.secret');
        json_out(['error'=>'chat_key_unavailable'], 503);
    }
    return $secret = $raw;
}

function chat_seal_private(string $der, int $uid): string {
    $iv = random_bytes(12);
    $tag = '';
    $ct = openssl_encrypt($der, 'aes-256-gcm', chat_key_secret(), OPENSSL_RAW_DATA, $iv, $tag, 'sakura-chat-key:' . $uid);
    if ($ct === false) json_out(['error' => 'server_error'], 500);
    return base64_encode($iv . $tag . $ct);
}

function chat_open_private(?string $sealed, int $uid): ?string {
    $raw = $sealed === null ? false : base64_decode($sealed, true);
    if ($raw === false || strlen($raw) < 29) return null;
    $plain = openssl_decrypt(substr($raw, 28), 'aes-256-gcm', chat_key_secret(), OPENSSL_RAW_DATA, substr($raw, 0, 12), substr($raw, 12, 16), 'sakura-chat-key:' . $uid);
    return $plain === false ? null : $plain;
}

/** 新しい鍵を作る。[公開鍵（非圧縮 65 バイトの base64url）, 秘密鍵 PKCS#8 DER] */
function chat_new_keypair(): array {
    $key = openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC]);
    if ($key === false || !openssl_pkey_export($key, $pem)) json_out(['error' => 'server_error'], 500);
    $details = openssl_pkey_get_details($key);
    $raw = "\x04" . str_pad($details['ec']['x'], 32, "\0", STR_PAD_LEFT) . str_pad($details['ec']['y'], 32, "\0", STR_PAD_LEFT);
    $der = base64_decode(preg_replace('/-----[^-]+-----|\s+/', '', $pem), true);
    if ($der === false) json_out(['error' => 'server_error'], 500);
    return [rtrim(strtr(base64_encode($raw), '+/', '-_'), '='), $der];
}

/**
 * 利用者の鍵を用意する（無ければ作る）。相手がまだ一度もメッセージを開いていなくても送れるように、
 * 相手の分もここで作る。[公開鍵, 秘密鍵 DER] を返す。
 */
function thread_ensure_key(PDO $pdo, int $uid): array {
    $find = $pdo->prepare('SELECT pub, sealed FROM trade_chat_keys WHERE user_id = ?');
    $find->execute([$uid]);
    $row = $find->fetch();
    if ($row && $row['sealed'] !== null) return chat_checked_pair($row, $uid);
    [$pub, $der] = chat_new_keypair();
    $sealed = chat_seal_private($der, $uid);
    if ($row) {
        // 先行版の、サーバーが秘密鍵を持たない鍵は置き換える（その鍵で書かれた分は読めない）
        $pdo->prepare('UPDATE trade_chat_keys SET pub = ?, sealed = ?, wrapped = NULL, updated_at = ? WHERE user_id = ? AND pub = ? AND sealed IS NULL')
            ->execute([$pub, $sealed, time(), $uid, $row['pub']]);
    } else {
        try {
            $pdo->prepare('INSERT INTO trade_chat_keys (user_id, pub, sealed, updated_at) VALUES (?, ?, ?, ?)')->execute([$uid, $pub, $sealed, time()]);
        } catch (PDOException $e) { /* 同時に作られた: 下で読み直す */ }
    }
    // 同時に作られたときは、先に入った方を使う
    $find->execute([$uid]);
    $row = $find->fetch();
    if (!$row) json_out(['error'=>'server_error'], 500);
    return chat_checked_pair($row, $uid);
}

// 公開鍵の差し替え、マスター鍵の変更、保管データの破損は、鍵の再発行とは区別する。
function chat_checked_pair(array $row, int $uid): array {
    $der = chat_open_private($row['sealed'], $uid);
    if ($der === null) json_out(['error'=>'chat_key_unavailable'], 503);
    $pem = "-----BEGIN PRIVATE KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PRIVATE KEY-----\n";
    $key = openssl_pkey_get_private($pem);
    $ec = $key ? (openssl_pkey_get_details($key)['ec'] ?? []) : [];
    if (($ec['curve_name'] ?? '') !== 'prime256v1') json_out(['error'=>'chat_key_unavailable'], 503);
    $raw = "\x04" . str_pad($ec['x'], 32, "\0", STR_PAD_LEFT) . str_pad($ec['y'], 32, "\0", STR_PAD_LEFT);
    $pub = rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
    if (!hash_equals($pub, (string)$row['pub'])) json_out(['error'=>'chat_key_unavailable'], 503);
    return [$pub, $der];
}

function thread_key_of(PDO $pdo, int $uid): string {
    static $publicKeys = [];
    return $publicKeys[$uid] ??= thread_ensure_key($pdo, $uid)[0];
}

/** 自分の鍵の情報（公開鍵だけ。秘密鍵は action=chat_private で本人にだけ渡す） */
function thread_my_key(PDO $pdo, int $uid): array {
    return ['pub' => thread_key_of($pdo, $uid)];
}

/** ログインした本人に、自分の秘密鍵を渡す（どの端末でもログインすれば読めるように） */
function get_chat_private(PDO $pdo, int $uid): never {
    if (isset($_SERVER['HTTP_SEC_FETCH_SITE']) && $_SERVER['HTTP_SEC_FETCH_SITE'] !== 'same-origin') {
        json_out(['error'=>'forbidden_origin'], 403);
    }
    header('Cross-Origin-Resource-Policy: same-origin');
    ensure_trade_thread_tables($pdo);
    [$pub, $der] = thread_ensure_key($pdo, $uid);
    header('Cache-Control: no-store');
    json_out(['user_id' => $uid, 'pub' => $pub, 'pkcs8' => rtrim(strtr(base64_encode($der), '+/', '-_'), '=')]);
}

function thread_row(PDO $pdo, int $id): ?array {
    $stmt = $pdo->prepare('SELECT * FROM trade_threads WHERE id = ?');
    $stmt->execute([$id]);
    $row = $stmt->fetch();
    return $row ?: null;
}

/** Buddies Account の表示名（取れなければ ''）。相談者の名前が未設定の会話で使う */
function thread_account_name(int $uid): string {
    static $names = [];
    if (array_key_exists($uid, $names)) return $names[$uid];
    $names[$uid] = '';
    if (!account_mode()) return '';
    try {
        account_libs();
        $stmt = satellite_security_db()->prepare('SELECT display_name, username FROM buddies_account WHERE id = ?');
        $stmt->execute([$uid]);
        $user = $stmt->fetch();
        if ($user) $names[$uid] = mb_substr(trim((string)($user['display_name'] ?: $user['username'])), 0, 30);
    } catch (Throwable $e) {
        error_log('[photos trade] account name: ' . $e->getMessage());
    }
    return $names[$uid];
}

/** 会話の相手の表示名。以前の「相談者」は実際の表示名に置き換える */
function thread_peer_alias(array $row, bool $isOwner): string {
    if (!$isOwner) return (string)$row['owner_alias'];
    $alias = (string)$row['guest_alias'];
    if ($alias === '' || $alias === '相談者') $alias = thread_account_name((int)$row['guest_id']) ?: '相談者';
    return $alias;
}

/** 参加者か確かめ、[行, 相手の ID, 自分が募集主か] を返す */
function thread_access(PDO $pdo, int $uid, $id): array {
    $row = is_numeric($id) ? thread_row($pdo, (int)$id) : null;
    if (!$row || ((int)$row['owner_id'] !== $uid && (int)$row['guest_id'] !== $uid)) json_out(['error' => 'thread_unavailable'], 404);
    $isOwner = (int)$row['owner_id'] === $uid;
    return [$row, $isOwner ? (int)$row['guest_id'] : (int)$row['owner_id'], $isOwner];
}

function thread_summary(PDO $pdo, array $row, int $uid): array {
    $isOwner = (int)$row['owner_id'] === $uid;
    $cleared = thread_cleared($row, $isOwner);
    $read = max($cleared, (int)($isOwner ? $row['owner_read'] : $row['guest_read']));
    $stmt = $pdo->prepare('SELECT COUNT(*) FROM trade_thread_messages WHERE thread_id = ? AND id > ? AND sender_id <> ?');
    $stmt->execute([(int)$row['id'], $read, $uid]);
    $peer = $isOwner ? (int)$row['guest_id'] : (int)$row['owner_id'];
    // 一覧で最新の1通を見せるため、暗号文のまま返す（復号は端末側）。自分で消した分は出さない
    $lastStmt = $pdo->prepare('SELECT id, sender_id, spub, rpub, iv, ct, created_at FROM trade_thread_messages WHERE thread_id = ? AND id > ? ORDER BY id DESC LIMIT 1');
    $lastStmt->execute([(int)$row['id'], $cleared]);
    $last = $lastStmt->fetch();
    return [
        'last' => $last ? ['id' => (int)$last['id'], 'mine' => (int)$last['sender_id'] === $uid, 'spub' => $last['spub'], 'rpub' => $last['rpub'],
            'iv' => $last['iv'], 'ct' => $last['ct'], 'at' => (int)$last['created_at']] : null,
        'id' => (int)$row['id'],
        'listing' => $row['listing_token'],
        'role' => $isOwner ? 'owner' : 'guest',
        'peer_alias' => thread_peer_alias($row, $isOwner),
        'peer_id' => $peer, // 交換予定の相手として記録するため
        'peer_pub' => thread_key_of($pdo, $peer),
        'unread' => (int)$stmt->fetchColumn(),
        'blocked' => $row['blocked_by'] !== null,
        'blocked_by_me' => $row['blocked_by'] !== null && (int)$row['blocked_by'] === $uid,
        'updated_at' => (int)$row['updated_at'],
        // 交換から始まった会話か（募集の相談ではない）と、まだ開ける交換
        'origin' => ($row['exchange_token'] ?? null) !== null && $row['listing_token'] === $row['exchange_token'] ? 'exchange' : 'listing',
        'exchange' => thread_open_exchange($pdo, $row),
    ];
}

/** 自分の側で消したメッセージの境目（この ID までは自分には見せない） */
function thread_cleared(array $row, bool $isOwner): int {
    return (int)($isOwner ? ($row['owner_cleared'] ?? 0) : ($row['guest_cleared'] ?? 0));
}

/** 自分で開き直した・新しいメッセージが来た会話は、一覧に戻す */
function thread_unhide(PDO $pdo, int $threadId, ?bool $isOwner): void {
    $set = $isOwner === null ? 'owner_hidden = 0, guest_hidden = 0' : ($isOwner ? 'owner_hidden = 0' : 'guest_hidden = 0');
    $pdo->prepare("UPDATE trade_threads SET $set WHERE id = ?")->execute([$threadId]);
}

/** 会話に結びついた交換が、まだ交換画面で開ける期間なら token を返す */
function thread_open_exchange(PDO $pdo, array $row): ?string {
    $token = $row['exchange_token'] ?? null;
    if ($token === null) return null;
    $stmt = $pdo->prepare('SELECT expires_at, completed_at FROM trade_exchanges WHERE token = ?');
    $stmt->execute([$token]);
    $exchange = $stmt->fetch();
    if (!$exchange) return null;
    $until = max((int)$exchange['expires_at'], (int)($exchange['completed_at'] ?? 0)) + THREAD_EXCHANGE_KEEP;
    return $until >= time() ? (string)$token : null;
}

/**
 * 交換の相手との会話を開く（無ければ作る）。交換画面の「メッセージ」から呼ぶ。
 * 同じ相手との会話があれば（募集の相談など）そこにまとめ、無ければ交換から始まった会話を作る。
 * 相手が決まるのは、コードで参加した・交換を完了した・交換リンクを開いて先に会話を始めた人。
 */
function open_exchange_thread(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    require_once __DIR__ . '/trade-exchange.php';
    $token = exchange_token($body['exchange'] ?? null);
    $exchange = exchange_row($pdo, $token);
    $now = time();
    // 交換中（と期限後しばらく）に加え、完了した交換は30日まで相手との会話を開ける（お礼を送るため）
    if (!$exchange) json_out(['error' => 'thread_unavailable'], 404);
    $openUntil = max((int)$exchange['expires_at'] + THREAD_EXCHANGE_KEEP,
        $exchange['completed_at'] !== null ? (int)$exchange['completed_at'] + THREAD_EXCHANGE_THANKS : 0);
    if ($openUntil < $now) {
        json_out(['error' => 'thread_unavailable'], 404);
    }
    $owner = (int)$exchange['owner_id'];
    $bound = $pdo->prepare('SELECT * FROM trade_threads WHERE exchange_token = ? ORDER BY updated_at DESC LIMIT 1');
    $bound->execute([$token]);
    $row = $bound->fetch() ?: null;
    if ($row && (int)$row['owner_id'] !== $uid && (int)$row['guest_id'] !== $uid) json_out(['error' => 'thread_unavailable'], 404);
    if (!$row) {
        $guest = $exchange['partner_id'] !== null ? (int)$exchange['partner_id'] : null;
        if ($guest === null) {
            if ($uid === $owner) json_out(['error' => 'chat_no_peer'], 409);
            if ((int)$exchange['expires_at'] < $now) json_out(['error' => 'thread_unavailable'], 404);
            $guest = $uid;
        }
        if ($uid !== $owner && $uid !== $guest) json_out(['error' => 'thread_unavailable'], 404);
        if ($owner === $guest) json_out(['error' => 'thread_self'], 400);
        $pair = $pdo->prepare('SELECT * FROM trade_threads WHERE (owner_id = ? AND guest_id = ?) OR (owner_id = ? AND guest_id = ?)
            ORDER BY CASE WHEN listing_token = ? THEN 0 ELSE 1 END, updated_at DESC');
        $pair->execute([$owner, $guest, $guest, $owner, $exchange['listing_token']]);
        $threads = $pair->fetchAll();
        // どちらかが止めた相手とは、交換からも会話を始めない
        foreach ($threads as $thread) if ($thread['blocked_by'] !== null) json_out(['error' => 'thread_unavailable'], 404);
        $row = $threads[0] ?? null;
        if (!$row) {
            $payload = json_decode((string)$exchange['payload'], true) ?: [];
            $ownerAlias = mb_substr(trim((string)($payload['alias'] ?? '')) ?: '交換相手', 0, 30);
            $guestName = $uid === $guest ? exchange_partner_name($pdo, $uid) : (string)($exchange['partner_name'] ?? '');
            $guestAlias = mb_substr(trim($guestName) ?: '交換相手', 0, 30);
            // 募集から始めた交換なら、その募集の会話として作る（あとで募集から相談しても同じ会話になる）
            $listing = $pdo->prepare('SELECT 1 FROM trade_listings WHERE token = ? AND user_id = ?');
            $listing->execute([$exchange['listing_token'], $owner]);
            $listingToken = $listing->fetchColumn() ? (string)$exchange['listing_token'] : $token;
            try {
                $pdo->prepare('INSERT INTO trade_threads (listing_token, owner_id, guest_id, owner_alias, guest_alias, created_at, updated_at, exchange_token)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)')->execute([$listingToken, $owner, $guest, $ownerAlias, $guestAlias, $now, $now, $token]);
            } catch (PDOException $e) { /* 同時に作られた */ }
            $find = $pdo->prepare('SELECT * FROM trade_threads WHERE listing_token = ? AND guest_id = ?');
            $find->execute([$listingToken, $guest]);
            $row = $find->fetch() ?: null;
            if (!$row) json_out(['error' => 'server_error'], 500);
        }
        // 交換中の会話を一覧の先頭に出す
        $pdo->prepare('UPDATE trade_threads SET exchange_token = ?, updated_at = ? WHERE id = ?')->execute([$token, max($now, (int)$row['updated_at']), (int)$row['id']]);
    }
    thread_unhide($pdo, (int)$row['id'], (int)$row['owner_id'] === $uid);
    $row = thread_row($pdo, (int)$row['id']);
    $mine = thread_my_key($pdo, $uid);
    json_out(['thread' => thread_summary($pdo, $row, $uid), 'my_pub' => $mine['pub'] ?? null, 'my_key' => $mine]);
}

/** 未読の合計だけを返す（下のタブのバッジ用。どの画面からも軽く呼べるように一覧は返さない） */
function count_unread_threads(PDO $pdo, int $uid): never {
    ensure_trade_thread_tables($pdo);
    $stmt = $pdo->prepare('SELECT COUNT(*) FROM trade_thread_messages m JOIN trade_threads t ON t.id = m.thread_id
        WHERE m.sender_id <> ? AND t.blocked_by IS NULL
          AND ((t.owner_id = ? AND m.id > t.owner_read) OR (t.guest_id = ? AND m.id > t.guest_read))');
    $stmt->execute([$uid, $uid, $uid]);
    $mine = thread_my_key($pdo, $uid);
    json_out(['unread' => (int)$stmt->fetchColumn(), 'my_pub' => $mine['pub'], 'my_key' => $mine]);
}

/** 自分が関わる会話の一覧（新しい順）。自分で消した会話は出さない */
function list_trade_threads(PDO $pdo, int $uid): never {
    ensure_trade_thread_tables($pdo);
    $stmt = $pdo->prepare('SELECT * FROM (
        SELECT t.*, CASE WHEN owner_id = ? THEN owner_restored ELSE guest_restored END AS restored
        FROM trade_threads t WHERE (owner_id = ? AND owner_hidden = 0) OR (guest_id = ? AND guest_hidden = 0)
    ) inbox WHERE updated_at >= ? OR restored >= ?
    ORDER BY CASE WHEN restored > updated_at THEN restored ELSE updated_at END DESC, id DESC LIMIT 50');
    $cutoff = time() - TRADE_THREAD_KEEP;
    $stmt->execute([$uid, $uid, $uid, $cutoff, $cutoff]);
    $threads = array_map(static fn($row) => thread_summary($pdo, $row, $uid), $stmt->fetchAll());
    // 自分がブロックした相手（会話を消していても、ここから解除できるように）。相手ごとに1件
    $blockedStmt = $pdo->prepare('SELECT * FROM trade_threads WHERE blocked_by = ? AND (owner_id = ? OR guest_id = ?) ORDER BY updated_at DESC LIMIT 100');
    $blockedStmt->execute([$uid, $uid, $uid]);
    $blocked = [];
    foreach ($blockedStmt->fetchAll() as $row) {
        $isOwner = (int)$row['owner_id'] === $uid;
        $peer = $isOwner ? (int)$row['guest_id'] : (int)$row['owner_id'];
        if (isset($blocked[$peer])) continue;
        $blocked[$peer] = ['thread' => (int)$row['id'], 'peer_id' => $peer, 'peer_alias' => thread_peer_alias($row, $isOwner)];
    }
    $blocked = array_values($blocked);
    // 一覧のアイコン（Buddies Account）。まとめて1回で引く
    $icons = function_exists('trade_owner_icons')
        ? trade_owner_icons(array_map(static fn($t) => ['user_id' => $t['peer_id']], [...$threads, ...$blocked])) : [];
    foreach ($threads as &$thread) $thread['peer_icon'] = $icons[$thread['peer_id']] ?? null;
    unset($thread);
    foreach ($blocked as &$entry) $entry['peer_icon'] = $icons[$entry['peer_id']] ?? null;
    unset($entry);
    $mine = thread_my_key($pdo, $uid);
    $recent = $pdo->prepare('SELECT t.*, d.deadline FROM trade_threads t JOIN
        (SELECT thread_id, MIN(expires_at) AS deadline FROM trade_thread_deletions
         WHERE user_id = ? AND expires_at > ? GROUP BY thread_id) d ON t.id = d.thread_id
        WHERE t.owner_id = ? OR t.guest_id = ? ORDER BY d.deadline DESC');
    $recent->execute([$uid, time(), $uid, $uid]);
    $deleted = [];
    foreach ($recent->fetchAll() as $row) {
        $deleted[] = ['id' => (int)$row['id'], 'peer_alias' => thread_peer_alias($row, (int)$row['owner_id'] === $uid),
            'expires_at' => (int)$row['deadline']];
    }
    json_out(['deleted' => $deleted, 'threads' => $threads, 'blocked' => $blocked, 'my_pub' => $mine['pub'] ?? null, 'my_key' => $mine]);
}

/** 通報せずに、この相手とのメッセージを止める（相手には知らせない）。既にどちらかが止めていればそのまま */
function block_trade_thread(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    [$row] = thread_access($pdo, $uid, $body['thread'] ?? null);
    $pdo->prepare('UPDATE trade_threads SET blocked_by = ? WHERE id = ? AND blocked_by IS NULL')->execute([$uid, (int)$row['id']]);
    json_out(['ok' => true, 'thread' => thread_summary($pdo, thread_row($pdo, (int)$row['id']), $uid)]);
}

/** 自分がブロックした相手のブロックを解除する（その相手との会話すべて）。相手が止めた分は解除できない */
function unblock_trade_thread(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    [$row, $peer] = thread_access($pdo, $uid, $body['thread'] ?? null);
    if ($row['blocked_by'] !== null && (int)$row['blocked_by'] !== $uid) json_out(['error' => 'thread_blocked'], 403);
    $pdo->prepare('UPDATE trade_threads SET blocked_by = NULL WHERE blocked_by = ?
        AND ((owner_id = ? AND guest_id = ?) OR (owner_id = ? AND guest_id = ?))')->execute([$uid, $uid, $peer, $peer, $uid]);
    json_out(['ok' => true, 'thread' => thread_summary($pdo, thread_row($pdo, (int)$row['id']), $uid)]);
}

/**
 * 会話を自分の側だけ削除する（相手の履歴はそのまま）。いまあるメッセージを自分には見せず、一覧から外す。
 * どちらかがまた送れば、その後のメッセージだけで一覧に戻る。ブロックは消しても続く。
 */
function delete_trade_threads(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    $ids = $body['threads'] ?? null;
    if (!is_array($ids) || !$ids || count($ids) > 50) json_out(['error' => 'thread_unavailable'], 400);
    $ids = array_unique(array_map('intval', $ids));
    sort($ids);
    foreach ($ids as $id) thread_access($pdo, $uid, $id);
    $pdo->beginTransaction();
    foreach ($ids as $id) {
        $row = lock_trade_thread($pdo, $id);
        if (!$row) continue;
        $isOwner = (int)$row['owner_id'] === $uid;
        $side = $isOwner ? 'owner' : 'guest';
        if ($row[$side . '_hidden']) continue;
        // 同じ秒の再削除は最初の境目にまとめる
        $expires = time() + THREAD_RESTORE_WINDOW;
        $check = $pdo->prepare('SELECT 1 FROM trade_thread_deletions WHERE thread_id = ? AND user_id = ? AND expires_at = ?');
        $check->execute([$id, $uid, $expires]);
        if (!$check->fetchColumn()) {
            $pdo->prepare('INSERT INTO trade_thread_deletions (thread_id,user_id,previous_clear,expires_at) VALUES (?,?,?,?)')
                ->execute([$id, $uid, thread_cleared($row, $isOwner), $expires]);
        }
        $max = $pdo->prepare('SELECT COALESCE(MAX(id), 0) FROM trade_thread_messages WHERE thread_id = ?');
        $max->execute([$id]);
        $last = (int)$max->fetchColumn();
        $pdo->prepare("UPDATE trade_threads SET {$side}_hidden = 1,
            {$side}_cleared = CASE WHEN {$side}_cleared < ? THEN ? ELSE {$side}_cleared END,
            {$side}_read = CASE WHEN {$side}_read < ? THEN ? ELSE {$side}_read END WHERE id = ?")
            ->execute([$last, $last, $last, $last, $id]);
    }
    $pdo->commit();
    json_out(['ok' => true, 'deleted' => count($ids)]);
}

// SQLite と MySQL の両方で削除・復元・期限切れ処理を直列化する
function lock_trade_thread(PDO $pdo, int $id): ?array {
    $pdo->prepare('UPDATE trade_threads SET id = id WHERE id = ?')->execute([$id]);
    return thread_row($pdo, $id);
}

function restore_trade_thread(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    [$row, , $isOwner] = thread_access($pdo, $uid, $body['thread'] ?? null);
    $id = (int)$row['id'];
    $side = $isOwner ? 'owner' : 'guest';
    $pdo->beginTransaction();
    lock_trade_thread($pdo, $id);
    $now = time();
    $stmt = $pdo->prepare('SELECT MIN(previous_clear) FROM trade_thread_deletions WHERE thread_id = ? AND user_id = ? AND expires_at > ?');
    $stmt->execute([$id, $uid, $now]);
    $previous = $stmt->fetchColumn();
    if ($previous === null || $previous === false) {
        $pdo->rollBack();
        json_out(['error' => 'restore_unavailable'], 404);
    }
    $pdo->prepare("UPDATE trade_threads SET {$side}_hidden = 0, {$side}_cleared = ?, {$side}_restored = ? WHERE id = ?")
        ->execute([$previous, $now, $id]);
    $pdo->prepare('DELETE FROM trade_thread_deletions WHERE thread_id = ? AND user_id = ?')->execute([$id, $uid]);
    $pdo->commit();
    json_out(['ok' => true]);
}

/** 募集への相談を始める（既にあればそれを返す）。相手の公開鍵がまだ無くても会話は作れる */
function open_trade_thread(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    $token = $body['listing'] ?? '';
    if (!is_string($token) || !preg_match('/^[a-f0-9]{32}$/D', $token)) json_out(['error' => 'thread_unavailable'], 404);
    $existing = $pdo->prepare('SELECT * FROM trade_threads WHERE listing_token = ? AND guest_id = ?');
    $existing->execute([$token, $uid]);
    $row = $existing->fetch();
    if (!$row) {
        $listing = $pdo->prepare('SELECT user_id, payload FROM trade_listings WHERE token = ?');
        $listing->execute([$token]);
        $found = $listing->fetch();
        if (!$found) json_out(['error' => 'thread_unavailable'], 404);
        $owner = (int)$found['user_id'];
        if ($owner === $uid) json_out(['error' => 'thread_self'], 400);
        $payload = json_decode((string)$found['payload'], true) ?: [];
        if (!empty($payload['paused'])) json_out(['error' => 'thread_unavailable'], 404);
        // 募集主がメッセージを受け付けない設定にしている募集には、新しい相談を始められない
        if (($payload['accept_messages'] ?? true) === false) json_out(['error' => 'thread_closed'], 403);
        // 以前の会話でどちらかが止めた相手からは、別の募集でも新しい相談を始められない
        $blocked = $pdo->prepare('SELECT 1 FROM trade_threads WHERE blocked_by IS NOT NULL
            AND ((owner_id = ? AND guest_id = ?) OR (owner_id = ? AND guest_id = ?)) LIMIT 1');
        $blocked->execute([$owner, $uid, $uid, $owner]);
        if ($blocked->fetchColumn()) json_out(['error' => 'thread_unavailable'], 404);
        $recent = $pdo->prepare('SELECT COUNT(*) FROM trade_threads WHERE guest_id = ? AND created_at >= ?');
        $recent->execute([$uid, time() - 86400]);
        if ((int)$recent->fetchColumn() >= TRADE_THREAD_NEW_PER_DAY) json_out(['error' => 'rate_limited'], 429);
        $alias = trim(preg_replace('/\s+/u', ' ', (string)($body['alias'] ?? '')));
        if ($alias === '' || $alias === '相談者') $alias = thread_account_name($uid);
        $alias = mb_substr($alias !== '' ? $alias : '相談者', 0, 30);
        $ownerAlias = mb_substr((string)($payload['alias'] ?? '募集主'), 0, 30);
        $now = time();
        try {
            $pdo->prepare('INSERT INTO trade_threads (listing_token, owner_id, guest_id, owner_alias, guest_alias, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)')->execute([$token, $owner, $uid, $ownerAlias, $alias, $now, $now]);
        } catch (PDOException $e) { /* 同時に作られた */ }
        $existing->execute([$token, $uid]);
        $row = $existing->fetch();
        if (!$row) json_out(['error' => 'server_error'], 500);
    } elseif ((int)$row['guest_hidden'] === 1) {
        thread_unhide($pdo, (int)$row['id'], false);
        $row = thread_row($pdo, (int)$row['id']);
    }
    $mine = thread_my_key($pdo, $uid);
    json_out(['thread' => thread_summary($pdo, $row, $uid), 'my_pub' => $mine['pub'] ?? null, 'my_key' => $mine]);
}

const TRADE_THREAD_EDIT_WINDOW = 900; // 送信後15分まで編集できる
const TRADE_THREAD_REACTIONS = ['👍', '❤️', '😂', '😮', '🙏', '🎉'];

/** メッセージの行を API の形にする（編集済みの印と、リアクションの集計を付ける） */
function thread_message_rows(PDO $pdo, array $rows, int $uid): array {
    $reactions = [];
    if ($rows) {
        $ids = array_map(static fn($m) => (int)$m['id'], $rows);
        $stmt = $pdo->prepare('SELECT message_id, user_id, emoji FROM trade_thread_reactions WHERE message_id IN ('
            . implode(', ', array_fill(0, count($ids), '?')) . ')');
        $stmt->execute($ids);
        foreach ($stmt->fetchAll() as $r) {
            $reactions[(int)$r['message_id']][] = ['emoji' => $r['emoji'], 'mine' => (int)$r['user_id'] === $uid];
        }
    }
    return array_map(static fn($m) => [
        'id' => (int)$m['id'], 'mine' => (int)$m['sender_id'] === $uid,
        'spub' => $m['spub'], 'rpub' => $m['rpub'], 'iv' => $m['iv'], 'ct' => $m['ct'], 'at' => (int)$m['created_at'],
        'edited' => !empty($m['edited_at']),
        'reactions' => $reactions[(int)$m['id']] ?? [],
    ], $rows);
}

function get_trade_thread(PDO $pdo, int $uid): never {
    ensure_trade_thread_tables($pdo);
    [$row, $peer, $isOwner] = thread_access($pdo, $uid, $_GET['thread'] ?? null);
    $cleared = thread_cleared($row, $isOwner);
    $after = max($cleared, (int)($_GET['after'] ?? 0));
    $now = time();
    $stmt = $pdo->prepare('SELECT id, sender_id, spub, rpub, iv, ct, created_at, edited_at FROM trade_thread_messages
        WHERE thread_id = ? AND id > ? ORDER BY id LIMIT 100');
    $stmt->execute([(int)$row['id'], $after]);
    $messages = thread_message_rows($pdo, $stmt->fetchAll(), $uid);
    // 前回の取得以降に編集・リアクションされた、手元にある分（since はサーバーの時刻）
    $changes = [];
    $since = (int)($_GET['since'] ?? 0);
    if ($since > 0 && $after > $cleared) {
        $changed = $pdo->prepare('SELECT id, sender_id, spub, rpub, iv, ct, created_at, edited_at FROM trade_thread_messages
            WHERE thread_id = ? AND id > ? AND id <= ? AND changed_at >= ? ORDER BY id LIMIT 100');
        $changed->execute([(int)$row['id'], $cleared, $after, $since]);
        $changes = thread_message_rows($pdo, $changed->fetchAll(), $uid);
    }
    if ($messages) {
        $last = end($messages)['id'];
        $pdo->prepare('UPDATE trade_threads SET ' . ($isOwner ? 'owner_read' : 'guest_read') . ' = ? WHERE id = ? AND '
            . ($isOwner ? 'owner_read' : 'guest_read') . ' < ?')->execute([$last, (int)$row['id'], $last]);
    }
    json_out(['messages' => $messages, 'changes' => $changes, 'now' => $now, 'peer_pub' => thread_key_of($pdo, $peer), 'blocked' => $row['blocked_by'] !== null,
        'blocked_by_me' => $row['blocked_by'] !== null && (int)$row['blocked_by'] === $uid,
        // 最初の読み込みでだけ、相手がどんな人か（受け取った側が送り主を確かめられるように）
        'peer' => (int)($_GET['after'] ?? 0) === 0 ? thread_peer_profile($pdo, $peer, thread_peer_alias($row, $isOwner)) : null,
        // 相手がどこまで読んだか（自分の送ったメッセージに「既読」を出す）
        'peer_read' => (int)($isOwner ? $row['guest_read'] : $row['owner_read'])]);
}

/**
 * 相手の公開プロフィール。募集に載せている名前・X・募集、完了した交換回数と公開評価の集計、使い始めた時期だけ。
 */
function thread_peer_profile(PDO $pdo, int $peer, string $alias): array {
    $listing = $pdo->prepare('SELECT token, payload FROM trade_listings WHERE user_id = ?');
    $listing->execute([$peer]);
    $row = $listing->fetch();
    $payload = $row ? (json_decode((string)$row['payload'], true) ?: []) : [];
    $trades = 0;
    try {
        $count = $pdo->prepare('SELECT COUNT(*) FROM trade_exchanges WHERE completed_at IS NOT NULL AND (owner_id = ? OR partner_id = ?)');
        $count->execute([$peer, $peer]);
        $trades = (int)$count->fetchColumn();
    } catch (Throwable $e) { /* 交換を使っていない環境 */ }
    $since = null;
    try {
        $first = $pdo->prepare('SELECT MIN(created_at) FROM trade_threads WHERE owner_id = ? OR guest_id = ?');
        $first->execute([$peer, $peer]);
        $since = ($value = $first->fetchColumn()) ? (int)$value : null;
    } catch (Throwable $e) {}
    $icons = function_exists('trade_owner_icons') ? trade_owner_icons([['user_id' => $peer]]) : [];
    require_once __DIR__ . '/trade-reviews.php';
    $rating = trade_review_summaries($pdo, [$peer])[$peer] ?? ['average' => null, 'count' => 0];
    $contact = is_string($payload['contact'] ?? null) && preg_match('/^[A-Za-z0-9_]{1,15}$/D', $payload['contact']) ? $payload['contact'] : null;
    return [
        'alias' => $alias,
        'icon' => $icons[$peer] ?? null,
        'contact' => $contact,
        'listing' => $row && empty($payload['paused']) ? (string)$row['token'] : null,
        'listing_alias' => is_string($payload['alias'] ?? null) ? mb_substr($payload['alias'], 0, 30) : null,
        'trades' => $trades,
        'rating' => $rating,
        'since' => $since,
    ];
}

/** 自分のメッセージを、送信後15分まで書き直す（端末で暗号化し直した本文に置き換える） */
function edit_trade_thread_message(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    [$row, $peer] = thread_access($pdo, $uid, $body['thread'] ?? null);
    if ($row['blocked_by'] !== null) json_out(['error' => 'thread_blocked'], 403);
    $id = filter_var($body['id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if (!$id) json_out(['error' => 'invalid_chat'], 400);
    $spub = thread_pub($body['spub'] ?? null);
    $rpub = thread_pub($body['rpub'] ?? null);
    [$iv, $ct] = chat_envelope($body, TRADE_THREAD_MAX_CT);
    if ($spub !== thread_key_of($pdo, $uid) || $rpub !== thread_key_of($pdo, $peer)) json_out(['error' => 'thread_key_changed'], 409);
    $now = time();
    $stmt = $pdo->prepare('UPDATE trade_thread_messages SET spub = ?, rpub = ?, iv = ?, ct = ?, edited_at = ?, changed_at = ?
        WHERE id = ? AND thread_id = ? AND sender_id = ? AND created_at >= ?');
    $stmt->execute([$spub, $rpub, $iv, $ct, $now, $now, $id, (int)$row['id'], $uid, $now - TRADE_THREAD_EDIT_WINDOW]);
    if (!$stmt->rowCount()) json_out(['error' => 'chat_edit_expired'], 409);
    json_out(['ok' => true, 'at' => $now]);
}

/** メッセージへのリアクション（1人1つ。同じものをもう一度押すと外す） */
function react_trade_thread_message(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    [$row] = thread_access($pdo, $uid, $body['thread'] ?? null);
    if ($row['blocked_by'] !== null) json_out(['error' => 'thread_blocked'], 403);
    $id = filter_var($body['id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    $emoji = $body['emoji'] ?? '';
    if (!$id || !is_string($emoji) || ($emoji !== '' && !in_array($emoji, TRADE_THREAD_REACTIONS, true))) json_out(['error' => 'invalid_chat'], 400);
    $found = $pdo->prepare('SELECT 1 FROM trade_thread_messages WHERE id = ? AND thread_id = ? AND id > ?');
    $found->execute([$id, (int)$row['id'], thread_cleared($row, (int)$row['owner_id'] === $uid)]);
    if (!$found->fetchColumn()) json_out(['error' => 'thread_unavailable'], 404);
    $now = time();
    $pdo->beginTransaction();
    $pdo->prepare('DELETE FROM trade_thread_reactions WHERE message_id = ? AND user_id = ?')->execute([$id, $uid]);
    if ($emoji !== '') {
        $pdo->prepare('INSERT INTO trade_thread_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)')->execute([$id, $uid, $emoji, $now]);
    }
    $pdo->prepare('UPDATE trade_thread_messages SET changed_at = ? WHERE id = ?')->execute([$now, $id]);
    $pdo->commit();
    $rows = $pdo->prepare('SELECT id, sender_id, spub, rpub, iv, ct, created_at, edited_at FROM trade_thread_messages WHERE id = ?');
    $rows->execute([$id]);
    json_out(['ok' => true, 'message' => thread_message_rows($pdo, $rows->fetchAll(), $uid)[0]]);
}

function send_trade_thread(PDO $pdo, int $uid, array $body): never {
    ensure_trade_thread_tables($pdo);
    [$row, $peer, $isOwner] = thread_access($pdo, $uid, $body['thread'] ?? null);
    if ($row['blocked_by'] !== null) json_out(['error' => 'thread_blocked'], 403);
    $spub = thread_pub($body['spub'] ?? null);
    $rpub = thread_pub($body['rpub'] ?? null);
    [$iv, $ct] = chat_envelope($body, TRADE_THREAD_MAX_CT);
    // 古い鍵で暗号化した送信は、相手が読めないので受け付けない（端末を替えた直後など）
    if ($spub !== thread_key_of($pdo, $uid)) json_out(['error' => 'thread_key_changed'], 409);
    if ($rpub !== thread_key_of($pdo, $peer)) json_out(['error' => 'thread_key_changed'], 409);
    $recent = $pdo->prepare('SELECT COUNT(*) FROM trade_thread_messages WHERE sender_id = ? AND created_at >= ?');
    $recent->execute([$uid, time() - 60]);
    if ((int)$recent->fetchColumn() >= TRADE_THREAD_PER_MINUTE) json_out(['error' => 'rate_limited'], 429);
    $now = time();
    $pdo->prepare('INSERT INTO trade_thread_messages (thread_id, sender_id, spub, rpub, iv, ct, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        ->execute([(int)$row['id'], $uid, $spub, $rpub, $iv, $ct, $now]);
    $id = (int)$pdo->lastInsertId();
    // 消していた側にも、新しいメッセージから一覧に戻す
    $pdo->prepare('UPDATE trade_threads SET updated_at = ?, owner_hidden = 0, guest_hidden = 0, ' . ($isOwner ? 'owner_read' : 'guest_read') . ' = ? WHERE id = ?')
        ->execute([$now, $id, (int)$row['id']]);
    // 相手に通知する。未読が続いているあいだは最初の1通だけ（連投で何度も鳴らさない）
    $peerRead = (int)($isOwner ? $row['guest_read'] : $row['owner_read']);
    $pending = $pdo->prepare('SELECT COUNT(*) FROM trade_thread_messages WHERE thread_id = ? AND sender_id = ? AND id > ? AND id < ?');
    $pending->execute([(int)$row['id'], $uid, $peerRead, $id]);
    if ((int)$pending->fetchColumn() === 0) {
        require_once __DIR__ . '/trade-push.php';
        $alias = preg_replace('/さん$/u', '', thread_peer_alias($row, !$isOwner)) ?: '相手';
        $threadId = (int)$row['id'];
        push_after_response(fn() => push_notify_user($pdo, $peer, [
            'title' => '櫻フォト',
            'body' => $alias . 'さんからメッセージが届きました',
            'url' => 'messages?thread=' . $threadId,
            'tag' => 'thread-' . $threadId,
        ], 'thread-' . $threadId));
    }
    // 30 日動きのない会話は、書き込みのついでに片付ける
    $cutoff = $now - TRADE_THREAD_KEEP;
    $old = $pdo->prepare('SELECT id FROM trade_threads WHERE
        (updated_at < ? AND owner_restored < ? AND guest_restored < ?
         AND id NOT IN (SELECT thread_id FROM trade_thread_deletions WHERE expires_at > ?))
        OR id IN (SELECT thread_id FROM trade_thread_deletions WHERE expires_at <= ?) LIMIT 50');
    $old->execute([$cutoff, $cutoff, $cutoff, $now, $now]);
    foreach ($old->fetchAll(PDO::FETCH_COLUMN) as $oldId) {
        $pdo->beginTransaction();
        $oldRow = lock_trade_thread($pdo, (int)$oldId);
        $pdo->prepare('DELETE FROM trade_thread_deletions WHERE thread_id = ? AND expires_at <= ?')->execute([$oldId, $now]);
        $pending = $pdo->prepare('SELECT 1 FROM trade_thread_deletions WHERE thread_id = ?');
        $pending->execute([$oldId]);
        if ($oldRow && !$pending->fetchColumn()) {
            $expired = max($oldRow['updated_at'], $oldRow['owner_restored'], $oldRow['guest_restored']) < $cutoff;
            $both = min($oldRow['owner_cleared'], $oldRow['guest_cleared']);
            $pdo->prepare('DELETE FROM trade_thread_messages WHERE thread_id = ? AND id <= ?')
                ->execute([$oldId, $expired ? PHP_INT_MAX : $both]);
            if ($expired) $pdo->prepare('DELETE FROM trade_threads WHERE id = ?')->execute([$oldId]);
        }
        $pdo->commit();
    }
    json_out(['ok' => true, 'id' => $id, 'at' => $now]);
}
