<?php
declare(strict_types=1);

/**
 * メッセージの通知（Web Push）。
 *
 * - 送るのは「〇〇さんからメッセージが届きました」という知らせだけ。本文は端末間で暗号化したままで、
 *   通知には載せない（サーバーは本文を読めないので、載せようがない）。
 * - 通知の中身自体も RFC 8291（aes128gcm）でブラウザの鍵に向けて暗号化して送るので、
 *   Apple / Google などのプッシュ配送事業者には相手の呼び名も見えない。
 * - 送り先は VAPID（RFC 8292）で署名。鍵は初回に生成して .data/vapid.json に置く
 *   （.env の VAPID_PUBLIC_KEY / VAPID_PRIVATE_PEM があればそちらを使う）。
 * - 同じ会話で未読が続いているあいだは、最初の1通だけ知らせる（連投で何度も鳴らさない）。
 * - 外部 PHP ライブラリは使わず、OpenSSL だけで実装している。
 */

const TRADE_PUSH_MAX_PER_USER = 10;
// 送り先として認めるプッシュ配送事業者（任意の URL へサーバーから接続させないため）
const TRADE_PUSH_HOSTS = '/(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/D';

function ensure_trade_push_table(PDO $pdo): void {
    static $done = false;
    if ($done) return;
    $done = true;
    $pdo->exec("CREATE TABLE IF NOT EXISTS trade_push_subs (
        id CHAR(64) NOT NULL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh VARCHAR(100) NOT NULL,
        auth VARCHAR(40) NOT NULL,
        created_at BIGINT NOT NULL,
        last_ok BIGINT
    )");
    try { $pdo->exec('CREATE INDEX trade_push_subs_user ON trade_push_subs (user_id)'); } catch (Throwable $e) { /* 既にある */ }
}

function push_b64u(string $bytes): string { return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '='); }
function push_b64u_decode(string $text): string|false {
    if (!preg_match('/^[A-Za-z0-9_-]*$/D', $text)) return false;
    return base64_decode(strtr($text, '-_', '+/') . str_repeat('=', (4 - strlen($text) % 4) % 4), true);
}

/** 生の P-256 公開鍵（0x04||X||Y、65 バイト）を OpenSSL の鍵にする */
function push_raw_public_key(string $raw): OpenSSLAsymmetricKey|false {
    if (strlen($raw) !== 65 || $raw[0] !== "\x04") return false;
    $der = hex2bin('3059301306072a8648ce3d020106082a8648ce3d030107034200') . $raw;
    $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
    return openssl_pkey_get_public($pem);
}

function push_key_raw(OpenSSLAsymmetricKey $key): string {
    $ec = openssl_pkey_get_details($key)['ec'];
    return "\x04" . str_pad($ec['x'], 32, "\0", STR_PAD_LEFT) . str_pad($ec['y'], 32, "\0", STR_PAD_LEFT);
}

function push_new_key(): OpenSSLAsymmetricKey {
    $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
    if (!$key) throw new RuntimeException('push_keygen_failed');
    return $key;
}

/** VAPID の鍵: ['public' => base64url の生公開鍵, 'private' => OpenSSL 鍵] */
function push_vapid(): array {
    static $vapid = null;
    if ($vapid) return $vapid;
    $public = env('VAPID_PUBLIC_KEY');
    $pem = str_replace('\n', "\n", env('VAPID_PRIVATE_PEM'));
    if ($public === '' || $pem === '') {
        $file = app_root() . '/.data/vapid.json';
        $saved = is_file($file) ? json_decode((string)file_get_contents($file), true) : null;
        if (!is_array($saved) || empty($saved['public']) || empty($saved['private'])) {
            $key = push_new_key();
            openssl_pkey_export($key, $exported);
            $saved = ['public' => push_b64u(push_key_raw($key)), 'private' => $exported];
            // 同時に2つ作られても、先に書けた方を使う
            $handle = fopen($file, 'x');
            if ($handle) { fwrite($handle, json_encode($saved)); fclose($handle); @chmod($file, 0600); }
            else $saved = json_decode((string)file_get_contents($file), true);
        }
        [$public, $pem] = [$saved['public'], $saved['private']];
    }
    $private = openssl_pkey_get_private($pem);
    if (!$private) throw new RuntimeException('push_vapid_invalid');
    return $vapid = ['public' => $public, 'private' => $private];
}

/** ES256 の署名を DER から JWT 用の r||s（64 バイト）にする */
function push_der_to_raw(string $der): string {
    $offset = 2 + (ord($der[1]) & 0x80 ? (ord($der[1]) & 0x7f) : 0);
    $parts = [];
    for ($i = 0; $i < 2; $i++) {
        $length = ord($der[$offset + 1]);
        $parts[] = str_pad(ltrim(substr($der, $offset + 2, $length), "\0"), 32, "\0", STR_PAD_LEFT);
        $offset += 2 + $length;
    }
    return $parts[0] . $parts[1];
}

function push_vapid_header(string $endpoint): string {
    $vapid = push_vapid();
    $url = parse_url($endpoint);
    $subject = env('VAPID_SUBJECT', 'https://buddies46.stars.ne.jp/');
    $input = push_b64u(json_encode(['typ' => 'JWT', 'alg' => 'ES256'])) . '.'
        . push_b64u(json_encode(['aud' => $url['scheme'] . '://' . $url['host'], 'exp' => time() + 43200, 'sub' => $subject], JSON_UNESCAPED_SLASHES));
    if (!openssl_sign($input, $signature, $vapid['private'], OPENSSL_ALGO_SHA256)) throw new RuntimeException('push_sign_failed');
    return 'vapid t=' . $input . '.' . push_b64u(push_der_to_raw($signature)) . ', k=' . $vapid['public'];
}

/** RFC 8291: ブラウザの公開鍵と auth で、通知の中身を aes128gcm で暗号化する */
function push_encrypt(string $plaintext, string $uaPublicRaw, string $authSecret): string {
    $uaKey = push_raw_public_key($uaPublicRaw);
    if (!$uaKey) throw new RuntimeException('push_bad_key');
    $asKey = push_new_key();
    $asPublicRaw = push_key_raw($asKey);
    $shared = openssl_pkey_derive($uaKey, $asKey);
    if ($shared === false) throw new RuntimeException('push_derive_failed');
    $ikm = hash_hkdf('sha256', $shared, 32, "WebPush: info\0" . $uaPublicRaw . $asPublicRaw, $authSecret);
    $salt = random_bytes(16);
    $cek = hash_hkdf('sha256', $ikm, 16, "Content-Encoding: aes128gcm\0", $salt);
    $nonce = hash_hkdf('sha256', $ikm, 12, "Content-Encoding: nonce\0", $salt);
    $cipher = openssl_encrypt($plaintext . "\x02", 'aes-128-gcm', $cek, OPENSSL_RAW_DATA, $nonce, $tag);
    if ($cipher === false) throw new RuntimeException('push_encrypt_failed');
    return $salt . pack('N', 4096) . chr(65) . $asPublicRaw . $cipher . $tag;
}

function push_valid_endpoint(mixed $endpoint): bool {
    if (!is_string($endpoint) || strlen($endpoint) > 1000) return false;
    $url = parse_url($endpoint);
    return ($url['scheme'] ?? '') === 'https' && isset($url['host']) && !isset($url['user']) && !isset($url['port'])
        && preg_match(TRADE_PUSH_HOSTS, strtolower($url['host']));
}

function get_push_key(): never {
    json_out(['public_key' => push_vapid()['public']]);
}

function save_push_subscription(PDO $pdo, int $uid, array $body): never {
    ensure_trade_push_table($pdo);
    $endpoint = $body['endpoint'] ?? null;
    $p256dh = $body['keys']['p256dh'] ?? null;
    $auth = $body['keys']['auth'] ?? null;
    if (!push_valid_endpoint($endpoint)) json_out(['error' => 'invalid_push'], 400);
    $rawKey = is_string($p256dh) ? push_b64u_decode($p256dh) : false;
    $rawAuth = is_string($auth) ? push_b64u_decode($auth) : false;
    if ($rawKey === false || !push_raw_public_key($rawKey) || $rawAuth === false || strlen($rawAuth) !== 16) {
        json_out(['error' => 'invalid_push'], 400);
    }
    $id = hash('sha256', $endpoint);
    // 同じブラウザで別の人がログインし直した場合も、最後にオンにした人のものにする
    $pdo->prepare('DELETE FROM trade_push_subs WHERE id = ?')->execute([$id]);
    $pdo->prepare('INSERT INTO trade_push_subs (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        ->execute([$id, $uid, $endpoint, $p256dh, $auth, time()]);
    // 古い端末の分は、新しい方から一定数だけ残す
    $stale = $pdo->prepare('SELECT id FROM trade_push_subs WHERE user_id = ? ORDER BY created_at DESC, id LIMIT 100 OFFSET ' . TRADE_PUSH_MAX_PER_USER);
    $stale->execute([$uid]);
    foreach ($stale->fetchAll(PDO::FETCH_COLUMN) as $old) $pdo->prepare('DELETE FROM trade_push_subs WHERE id = ?')->execute([$old]);
    json_out(['ok' => true]);
}

function delete_push_subscription(PDO $pdo, int $uid, array $body): never {
    ensure_trade_push_table($pdo);
    $endpoint = $body['endpoint'] ?? null;
    if (!is_string($endpoint)) json_out(['error' => 'invalid_push'], 400);
    $pdo->prepare('DELETE FROM trade_push_subs WHERE id = ? AND user_id = ?')->execute([hash('sha256', $endpoint), $uid]);
    json_out(['ok' => true]);
}

/** 1件のプッシュを送る。戻り値は HTTP ステータス（0 は接続できなかった） */
function push_send_one(array $sub, string $payload, string $topic): int {
    $body = push_encrypt($payload, (string)push_b64u_decode($sub['p256dh']), (string)push_b64u_decode($sub['auth']));
    $curl = curl_init($sub['endpoint']);
    curl_setopt_array($curl, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 5,
        CURLOPT_CONNECTTIMEOUT => 3,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
        CURLOPT_HTTPHEADER => [
            'Content-Type: application/octet-stream',
            'Content-Encoding: aes128gcm',
            'TTL: 86400',
            'Urgency: normal',
            'Topic: ' . $topic,
            'Authorization: ' . push_vapid_header($sub['endpoint']),
        ],
    ]);
    curl_exec($curl);
    return (int)curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
}

/** 利用者のすべての端末へ知らせる。届かなくなった登録（404/410）は消す */
function push_notify_user(PDO $pdo, int $uid, array $message, string $topic): void {
    ensure_trade_push_table($pdo);
    $stmt = $pdo->prepare('SELECT * FROM trade_push_subs WHERE user_id = ?');
    $stmt->execute([$uid]);
    $payload = json_encode($message, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    foreach ($stmt->fetchAll() as $sub) {
        try {
            if (!push_valid_endpoint($sub['endpoint'])) continue;
            $status = push_send_one($sub, $payload, $topic);
            if ($status === 404 || $status === 410) {
                $pdo->prepare('DELETE FROM trade_push_subs WHERE id = ?')->execute([$sub['id']]);
            } elseif ($status >= 200 && $status < 300) {
                $pdo->prepare('UPDATE trade_push_subs SET last_ok = ? WHERE id = ?')->execute([time(), $sub['id']]);
            } else {
                error_log('trade push failed: HTTP ' . $status);
            }
        } catch (Throwable $e) {
            error_log('trade push failed: ' . $e->getMessage());
        }
    }
}

/** 応答を返し終えてから送る（送信者を配送事業者の応答待ちにさせない） */
function push_after_response(callable $send): void {
    register_shutdown_function(function () use ($send) {
        if (function_exists('fastcgi_finish_request')) fastcgi_finish_request();
        try { $send(); } catch (Throwable $e) { error_log('trade push failed: ' . $e->getMessage()); }
    });
}
