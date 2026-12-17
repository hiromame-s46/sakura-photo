<?php
/**
 * 共通ブートストラップ
 * - .env の読み込み（アプリルート/.data/.env、Web からは .htaccess で遮断）
 * - PDO 接続（SQLite: .data/app.sqlite / MySQL は .env で切替）
 * - ログイン状態の解決
 *
 * ログインは Buddies Account（satellite/account）と共通:
 * サーバー上では satellite/lib の共通ヘルパーを使い、共通 Cookie
 * 「sakulabo_token」を buddies_account_sessions / buddies_account で検証する。
 * このアプリの user_id は Buddies Account のユーザー ID（buddies_account.id）。
 * /account 側のファイルは一切変更しない（読み取り専用で利用）。
 * ローカル開発環境（共通 lib が無い場所）では従来のスタブにフォールバック。
 */
declare(strict_types=1);

function app_root(): string {
    return dirname(__DIR__); // アプリルート（api/ の 1 つ上）
}

function env_load(): array {
    static $env = null;
    if ($env !== null) return $env;
    $env = [];
    $path = app_root() . '/.data/.env';
    if (is_file($path)) {
        foreach (file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            $line = trim($line);
            if ($line === '' || $line[0] === '#') continue;
            $pos = strpos($line, '=');
            if ($pos === false) continue;
            $env[trim(substr($line, 0, $pos))] = trim(substr($line, $pos + 1));
        }
    }
    return $env;
}

function env(string $key, string $default = ''): string {
    $e = env_load();
    return $e[$key] ?? $default;
}

function db(): PDO {
    static $pdo = null;
    if ($pdo !== null) return $pdo;
    $dsn = env('DB_DSN');
    if ($dsn === '') {
        $driver = env('DB_DRIVER', 'sqlite');
        if ($driver === 'mysql') {
            $dsn = 'mysql:host=127.0.0.1;dbname=photo_vault;charset=utf8mb4';
        } else {
            $file = app_root() . '/.data/app.sqlite';
            $dsn = 'sqlite:' . $file;
        }
    }
    $pdo = new PDO($dsn, env('DB_USER') ?: null, env('DB_PASS') ?: null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
    ]);
    if (str_starts_with($dsn, 'sqlite:')) {
        $pdo->exec('PRAGMA busy_timeout = 5000');
        $pdo->exec('PRAGMA foreign_keys = ON');
        $pdo->exec('PRAGMA journal_mode = WAL');
    }
    return $pdo;
}

/**
 * カタログマスタ接続（共有 MySQL buddies46_data の photos_members / photos_kinds / photos_catalog）。
 * 接続情報は他サービスと同じ api/config.php を使う（DB 名だけ buddies46_data に差し替える）。
 * 設定ファイルが無いローカル開発環境では従来の SQLite db() にフォールバックする。
 */
function catalog_db(): PDO {
    static $pdo = null;
    if ($pdo !== null) return $pdo;
    $configPath = dirname(__DIR__, 4) . '/api/config.php';
    if (!is_file($configPath)) {
        $local = db();
        if ($local->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite') {
            // Keep the shared catalog's table names available to the local SQLite schema.
            $local->exec('CREATE TEMP VIEW IF NOT EXISTS photos_members AS SELECT id, name, generation FROM main.members');
            $local->exec('CREATE TEMP VIEW IF NOT EXISTS photos_kinds AS SELECT id, name FROM main.kinds');
            $local->exec('CREATE TEMP VIEW IF NOT EXISTS photos_catalog AS SELECT id, member_id, kind_id, pose FROM main.catalog');
        }
        return $pdo = $local;
    }
    $config = require $configPath;
    $pdo = new PDO(
        'mysql:host=' . $config['host'] . ';dbname=buddies46_data;charset=utf8mb4',
        $config['username'],
        $config['password'],
        [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]
    );
    return $pdo;
}

/** catalog_id 群に対するカタログ詳細を catalog_id キーの連想配列で返す */
function catalog_details(array $catalogIds): array {
    $ids = array_values(array_unique(array_map('intval', $catalogIds)));
    if (!$ids) return [];
    $placeholders = implode(', ', array_fill(0, count($ids), '?'));
    $stmt = catalog_db()->prepare(
        "SELECT c.id AS catalog_id, c.member_id, m.name AS member_name, c.kind_id, k.name AS kind_name, c.pose
         FROM photos_catalog c
         JOIN photos_members m ON m.id = c.member_id
         JOIN photos_kinds k ON k.id = c.kind_id
         WHERE c.id IN ($placeholders)"
    );
    $stmt->execute($ids);
    $out = [];
    foreach ($stmt->fetchAll() as $row) $out[(int)$row['catalog_id']] = $row;
    return $out;
}

/**
 * 一覧系の GET 用。内容が前回と同じなら本文を送らず 304 だけ返す（ブラウザが手元の写しを使う）。
 * 利用者ごとに内容が違うので private。no-cache は「使う前に必ず確かめる」の意味で、古い内容は出さない。
 */
function json_out_revalidate(array $data): void {
    $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $etag = '"' . substr(hash('sha256', $json), 0, 32) . '"';
    header('Cache-Control: private, no-cache');
    header('ETag: ' . $etag);
    header('Vary: Cookie');
    header('X-Content-Type-Options: nosniff');
    if (trim((string)($_SERVER['HTTP_IF_NONE_MATCH'] ?? '')) === $etag) {
        http_response_code(304);
        exit;
    }
    header('Content-Type: application/json; charset=utf-8');
    echo $json;
    exit;
}

function json_out($data, int $code = 200): void {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: private, no-store');
    header('X-Content-Type-Options: nosniff');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

if (PHP_SAPI !== 'cli') {
    set_exception_handler(static function (Throwable $error): void {
        error_log('[photos API] ' . get_class($error) . ' (' . $error->getCode() . ') in ' . basename($error->getFile()) . ':' . $error->getLine());
        if ($error instanceof PDOException && in_array((int)($error->errorInfo[1] ?? 0), [5, 6, 1205, 1213], true)) {
            header('Retry-After: 2');
            json_out(['error' => 'collection_busy'], 503);
        }
        json_out(['error' => 'server_error'], 500);
    });
}

function json_body(): array {
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') return [];
    $data = json_decode($raw, true);
    return is_array($data) ? $data : [];
}

/** JSON writes from this application. Browser requests from other origins are rejected. */
function json_post(int $limit = 1048576): array {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
        header('Allow: POST');
        json_out(['error' => 'method_not_allowed'], 405);
    }
    if (isset($_SERVER['HTTP_SEC_FETCH_SITE']) && !in_array($_SERVER['HTTP_SEC_FETCH_SITE'], ['same-origin', 'none'], true)) {
        json_out(['error' => 'forbidden_origin'], 403);
    }
    $contentType = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '')[0]));
    if ($contentType !== 'application/json') json_out(['error' => 'invalid_content_type'], 415);
    $raw = file_get_contents('php://input', false, null, 0, $limit + 1);
    if ($raw === false || strlen($raw) > $limit) json_out(['error' => 'too_large'], 413);
    $body = json_decode($raw, true);
    if (!is_array($body)) json_out(['error' => 'invalid_json'], 400);
    return $body;
}

/* ============ Buddies Account 連携 ============ */

/** サーバー上の共通 lib（satellite/lib）が利用できるか */
function account_mode(): bool {
    return is_file(__DIR__ . '/../../lib/account-session.php')
        && is_file(__DIR__ . '/../../lib/security.php');
}

function account_libs(): void {
    static $loaded = false;
    if ($loaded) return;
    $loaded = true;
    require_once __DIR__ . '/../../lib/security.php';
    require_once __DIR__ . '/../../lib/account-session.php';
}

/** ログイン中の Buddies Account ユーザー（id / username / display_name）。未ログインは null */
function current_account_user(): ?array {
    static $cache = false; // false=未解決, null=未ログイン, array=ユーザー
    if ($cache !== false) return $cache;
    $cache = null;
    if (!account_mode()) return null;
    account_libs();
    $token = satellite_account_token();
    if (!$token) return null;
    try {
        $pdo = satellite_security_db();
        try {
            $st = $pdo->prepare(
                'SELECT u.id, u.username, u.display_name, u.user_icon,
                        (SELECT COUNT(*) FROM buddies_verified_accounts va WHERE va.user_id = u.id) AS verified_cnt
                 FROM buddies_account_sessions s
                 JOIN buddies_account u ON u.id = s.user_id
                 WHERE s.token = ? AND s.expires_at > NOW() LIMIT 1'
            );
            $st->execute([hash('sha256', $token)]);
        } catch (Throwable $e2) {
            // verified テーブルが無い環境ではバッジなしで解決する
            $st = $pdo->prepare(
                'SELECT u.id, u.username, u.display_name, u.user_icon, 0 AS verified_cnt
                 FROM buddies_account_sessions s
                 JOIN buddies_account u ON u.id = s.user_id
                 WHERE s.token = ? AND s.expires_at > NOW() LIMIT 1'
            );
            $st->execute([hash('sha256', $token)]);
        }
        $row = $st->fetch();
        if ($row) {
            $row['id'] = (int)$row['id'];
            $row['verified'] = (int)($row['verified_cnt'] ?? 0) > 0;
            unset($row['verified_cnt']);
            $cache = $row;
        }
    } catch (Throwable $e) {
        error_log('[photos auth] ' . $e->getMessage());
    }
    return $cache;
}

/* ============ ローカル開発用スタブ（サーバー上では使われない） ============ */

function dev_auth_enabled(): bool {
    $loopback = in_array($_SERVER['REMOTE_ADDR'] ?? '', ['127.0.0.1', '::1'], true);
    return $loopback && (PHP_SAPI === 'cli-server' || env('PHOTOS_DEV_AUTH') === '1');
}

function session_boot(): void {
    if (session_status() === PHP_SESSION_ACTIVE) return;
    session_name('PVSESSID');
    session_set_cookie_params([
        'lifetime' => 0,
        'path' => '/',
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
    session_start();
}

// Buddies Account 自体は変更せず、櫻フォトへのアクセスだけを止める。
function ensure_photo_suspensions(PDO $pdo): void {
    $pdo->exec('CREATE TABLE IF NOT EXISTS photo_suspensions (
        user_id BIGINT PRIMARY KEY, reason TEXT NOT NULL, created_at BIGINT NOT NULL
    )');
}

require_once __DIR__ . '/photo-access.php';

function current_user_id(): ?int {
    $uid = photo_identity();
    if ($uid !== null) check_photo_access($uid);
    return $uid;
}

function require_user_id(): int {
    $uid = current_user_id();
    if ($uid === null) json_out(['error' => 'unauthorized'], 401);
    return $uid;
}
