<?php
declare(strict_types=1);

const PHOTO_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const PHOTO_DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
const PHOTO_DRIVE_TOKEN = 'https://oauth2.googleapis.com/token';
const PHOTO_DRIVE_MAX_IMAGE = 8 * 1024 * 1024;

final class PhotoDriveError extends RuntimeException {}

function drive_config(): ?array {
    $client = env('DRIVE_CLIENT_ID');
    $secret = env('DRIVE_CLIENT_SECRET');
    $redirect = env('DRIVE_REDIRECT_URI');
    $key = env('DRIVE_TOKEN_KEY');
    $url = parse_url($redirect);
    $local = dev_auth_enabled() && ($url['scheme'] ?? '') === 'http' && in_array($url['host'] ?? '', ['127.0.0.1', 'localhost'], true);
    if (!function_exists('curl_init') || !function_exists('openssl_encrypt')
        || !preg_match('/^[a-z0-9.-]+\.apps\.googleusercontent\.com$/Di', $client)
        || $secret === '' || !preg_match('/^[0-9a-f]{64}$/Di', $key)
        || (!$local && ($url['scheme'] ?? '') !== 'https') || !isset($url['host'])
        || !str_ends_with($url['path'] ?? '', '/api/drive-callback.php')
        || isset($url['query']) || isset($url['fragment']) || isset($url['user']) || isset($url['pass'])) return null;
    return [$client, $secret, $redirect, hex2bin($key)];
}

function drive_required_config(): array {
    return drive_config() ?? throw new PhotoDriveError('drive_not_configured', 503);
}

/** Serialize credential refresh, replacement and folder creation per account. */
function drive_with_lock(int $uid, callable $operation): mixed {
    $dir = app_root() . '/.data/drive';
    if (!is_dir($dir) && !@mkdir($dir, 0700) && !is_dir($dir)) throw new PhotoDriveError('drive_unavailable', 503);
    $lock = @fopen($dir . '/' . $uid . '.lock', 'c');
    if (!$lock) throw new PhotoDriveError('drive_unavailable', 503);
    @chmod($dir . '/' . $uid . '.lock', 0600);
    try {
        if (!flock($lock, LOCK_EX)) throw new PhotoDriveError('drive_unavailable', 503);
        return $operation($dir . '/' . $uid . '.enc');
    } finally {
        fclose($lock);
    }
}

function drive_read_connection(string $file, int $uid, array $config): ?array {
    if (!is_file($file)) return null;
    $encrypted = @file_get_contents($file);
    if ($encrypted === false || strlen($encrypted) < 29) throw new PhotoDriveError('drive_unavailable', 503);
    $plain = openssl_decrypt(substr($encrypted, 28), 'aes-256-gcm', $config[3], OPENSSL_RAW_DATA,
        substr($encrypted, 0, 12), substr($encrypted, 12, 16), 'photos-drive:' . $uid . ':' . $config[0]);
    $data = $plain === false ? null : json_decode($plain, true);
    if (!is_array($data)) throw new PhotoDriveError('drive_unavailable', 503);
    return $data;
}

function drive_store_connection(string $file, int $uid, array $config, array $data): void {
    $nonce = random_bytes(12);
    $encrypted = openssl_encrypt(json_encode($data, JSON_THROW_ON_ERROR), 'aes-256-gcm', $config[3], OPENSSL_RAW_DATA,
        $nonce, $tag, 'photos-drive:' . $uid . ':' . $config[0]);
    if ($encrypted === false) throw new PhotoDriveError('drive_unavailable', 503);
    $tmp = $file . '.' . bin2hex(random_bytes(8));
    $stream = @fopen($tmp, 'xb');
    if (!$stream) throw new PhotoDriveError('drive_unavailable', 503);
    try {
        $sealed = $nonce . $tag . $encrypted;
        if (!chmod($tmp, 0600) || fwrite($stream, $sealed) !== strlen($sealed) || !fflush($stream) || !rename($tmp, $file)) {
            throw new PhotoDriveError('drive_unavailable', 503);
        }
    } finally {
        fclose($stream);
        if (is_file($tmp)) @unlink($tmp);
    }
}

/** Calls only fixed Google API hosts. Limit upstream responses, including downloaded media. */
function drive_http(string $url, array $headers = [], ?string $body = null, int $limit = 131072, ?string $method = null): array {
    $curl = curl_init($url);
    $result = '';
    curl_setopt_array($curl, [
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_CONNECTTIMEOUT => 4,
        CURLOPT_TIMEOUT => $limit > 131072 || $body !== null && strlen($body) > 131072 ? 25 : 12,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_WRITEFUNCTION => static function ($curl, string $chunk) use (&$result, $limit): int {
            if (strlen($result) + strlen($chunk) > $limit) return 0;
            $result .= $chunk;
            return strlen($chunk);
        },
    ]);
    if ($body !== null) curl_setopt_array($curl, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $body]);
    if ($method !== null) curl_setopt($curl, CURLOPT_CUSTOMREQUEST, $method);
    $ok = curl_exec($curl);
    $status = curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    if ($ok === false || $status >= 500 || $status === 429) throw new PhotoDriveError('drive_unavailable', 503);
    return [$status, $result];
}

function drive_token_request(array $config, array $payload): array {
    [$status, $raw] = drive_http(PHOTO_DRIVE_TOKEN, ['Content-Type: application/x-www-form-urlencoded'],
        http_build_query(['client_id' => $config[0], 'client_secret' => $config[1]] + $payload));
    $data = json_decode($raw, true) ?? [];
    if ($status !== 200) {
        if (($data['error'] ?? '') === 'invalid_grant') throw new PhotoDriveError('drive_required', 403);
        throw new PhotoDriveError('drive_unavailable', 503);
    }
    if (!is_string($data['access_token'] ?? null) || !preg_match('#^[A-Za-z0-9._+~/=-]{1,4096}$#D', $data['access_token'])) {
        throw new PhotoDriveError('drive_unavailable', 503);
    }
    return $data;
}

function drive_apply_tokens(array $connection, array $tokens): array {
    $connection['access'] = $tokens['access_token'];
    $connection['expires'] = time() + max(1, (int)($tokens['expires_in'] ?? 0));
    if (!empty($tokens['refresh_token']) && is_string($tokens['refresh_token'])) $connection['refresh'] = $tokens['refresh_token'];
    return $connection;
}

function drive_refresh_connection(string $file, int $uid, array $config, array $connection, ?string $expiredToken = null): array {
    if (($connection['expires'] ?? 0) > time() + 60 && $connection['access'] !== $expiredToken) return $connection;
    try {
        $connection = drive_apply_tokens($connection, drive_token_request($config, [
            'refresh_token' => $connection['refresh'], 'grant_type' => 'refresh_token',
        ]));
    } catch (PhotoDriveError $error) {
        if ($error->getMessage() === 'drive_required' && is_file($file) && !unlink($file)) throw new PhotoDriveError('drive_unavailable', 503);
        throw $error;
    }
    drive_store_connection($file, $uid, $config, $connection);
    return $connection;
}

function drive_connection(int $uid, ?string $expiredToken = null): array {
    $config = drive_required_config();
    return drive_with_lock($uid, static function (string $file) use ($uid, $config, $expiredToken): array {
        $connection = drive_read_connection($file, $uid, $config);
        if (!$connection) throw new PhotoDriveError('drive_required', 403);
        return drive_refresh_connection($file, $uid, $config, $connection, $expiredToken);
    });
}

function drive_request(int $uid, string $url, array $headers = [], ?string $body = null, int $limit = 131072, ?string $method = null): array {
    $token = drive_connection($uid)['access'];
    [$status, $raw] = drive_http($url, ['Authorization: Bearer ' . $token, ...$headers], $body, $limit, $method);
    if ($status === 401) {
        $token = drive_connection($uid, $token)['access'];
        [$status, $raw] = drive_http($url, ['Authorization: Bearer ' . $token, ...$headers], $body, $limit, $method);
    }
    if ($status === 401) throw new PhotoDriveError('drive_required', 403);
    return [$status, $raw];
}

/** 所持枚数バックアップの記録（最後に保存した内容のハッシュ・日時・ファイル名）。秘密情報は含まない */
function drive_backup_state_path(int $uid): string {
    return app_root() . '/.data/drive/' . $uid . '.backup.json';
}

/** 接続し直したら（別のアカウントかもしれないので）次の機会に必ず保存し直す */
function drive_forget_backup(int $uid): void {
    $file = drive_backup_state_path($uid);
    if (is_file($file)) @unlink($file);
}

function drive_file_id(mixed $id): bool {
    return is_string($id) && (bool)preg_match('/^[A-Za-z0-9_-]{1,58}$/D', $id);
}

/** Check that the file was written for this account before accepting a collection reference. */
function drive_check_image(string $id, int $uid): void {
    if (!drive_file_id($id)) throw new PhotoDriveError('invalid_drive_image', 400);
    [$status, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '/' . rawurlencode($id) . '?fields=id,mimeType,trashed,appProperties');
    $file = json_decode($raw, true);
    if ($status !== 200 || ($file['id'] ?? '') !== $id || !empty($file['trashed'])
        || !in_array($file['mimeType'] ?? '', ['image/jpeg', 'image/webp', 'image/png'], true)
        || ($file['appProperties']['photos_owner'] ?? '') !== (string)$uid) {
        throw new PhotoDriveError('invalid_drive_image', 400);
    }
}

function require_drive_image(string $id, int $uid): string {
    try {
        drive_check_image($id, $uid);
        return 'drive:' . $id;
    } catch (PhotoDriveError $error) {
        json_out(['error' => $error->getMessage()], $error->getCode());
    }
}

function drive_folder(int $uid, ?string $missingFolder = null): string {
    $config = drive_required_config();
    return drive_with_lock($uid, static function (string $file) use ($uid, $config, $missingFolder): string {
        $connection = drive_read_connection($file, $uid, $config);
        if (!$connection) throw new PhotoDriveError('drive_required', 403);
        $connection = drive_refresh_connection($file, $uid, $config, $connection);
        $cached = $connection['folder'] ?? null;
        if (drive_file_id($cached) && $cached !== $missingFolder) return $cached;
        $params = http_build_query([
            'q' => "name = '櫻フォト' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and 'root' in parents",
            'spaces' => 'drive', 'fields' => 'files(id)', 'orderBy' => 'createdTime', 'pageSize' => 10,
        ]);
        $headers = ['Authorization: Bearer ' . $connection['access']];
        [$status, $raw] = drive_http(PHOTO_DRIVE_FILES . '?' . $params, $headers);
        if ($status === 401) {
            $connection = drive_refresh_connection($file, $uid, $config, $connection, $connection['access']);
            $headers = ['Authorization: Bearer ' . $connection['access']];
            [$status, $raw] = drive_http(PHOTO_DRIVE_FILES . '?' . $params, $headers);
        }
        if ($status !== 200) throw new PhotoDriveError('drive_unavailable', 503);
        $folder = null;
        foreach ((json_decode($raw, true)['files'] ?? []) as $candidate) {
            if (drive_file_id($candidate['id'] ?? null) && $candidate['id'] !== $missingFolder) {
                $folder = $candidate['id'];
                break;
            }
        }
        if (!$folder) {
            [$status, $raw] = drive_http(PHOTO_DRIVE_FILES . '?fields=id', [...$headers, 'Content-Type: application/json'],
                json_encode(['name' => '櫻フォト', 'mimeType' => 'application/vnd.google-apps.folder'], JSON_THROW_ON_ERROR));
            $folder = json_decode($raw, true)['id'] ?? null;
            if ($status >= 300 || !drive_file_id($folder)) throw new PhotoDriveError('drive_unavailable', 503);
        }
        $connection['folder'] = $folder;
        drive_store_connection($file, $uid, $config, $connection);
        return $folder;
    });
}

function drive_upload(int $uid, string $id, string $name, string $image, string $mime): void {
    $folder = drive_folder($uid);
    $boundary = 'photos-' . bin2hex(random_bytes(18));
    for ($attempt = 0; $attempt < 2; $attempt++) {
        $meta = json_encode(['id' => $id, 'name' => $name, 'parents' => [$folder], 'appProperties' => ['photos_owner' => (string)$uid]],
            JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE);
        $body = "--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n$meta\r\n"
            . "--$boundary\r\nContent-Type: $mime\r\n\r\n$image\r\n--$boundary--\r\n";
        [$status, $raw] = drive_request($uid, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
            ['Content-Type: multipart/related; boundary=' . $boundary], $body);
        if ($status < 300 && (json_decode($raw, true)['id'] ?? '') === $id) return;
        if ($status === 409) { drive_check_image($id, $uid); return; }
        if ($status !== 404 || $attempt !== 0) break;
        $folder = drive_folder($uid, $folder);
    }
    throw new PhotoDriveError('drive_unavailable', 503);
}
