<?php
declare(strict_types=1);

function drive_oauth_session(array $config): void {
    if (session_status() === PHP_SESSION_ACTIVE) session_write_close();
    session_name('PhotosDriveOAuth');
    $cookie = $_COOKIE[session_name()] ?? '';
    session_id(is_string($cookie) && preg_match('/^[a-zA-Z0-9,-]{22,128}$/D', $cookie) ? $cookie : '');
    session_set_cookie_params([
        'lifetime' => 0, 'path' => dirname(parse_url($config[2], PHP_URL_PATH)) . '/',
        'secure' => str_starts_with($config[2], 'https:'), 'httponly' => true, 'samesite' => 'Lax',
    ]);
    if (!session_start(['use_strict_mode' => true, 'use_only_cookies' => true])) {
        throw new PhotoDriveError('drive_unavailable', 503);
    }
}

function drive_begin_oauth(int $uid): string {
    $config = drive_required_config();
    drive_oauth_session($config);
    $state = bin2hex(random_bytes(32));
    $verifier = bin2hex(random_bytes(48));
    $_SESSION['drive_flow'] = ['state' => $state, 'uid' => $uid, 'verifier' => $verifier, 'expires' => time() + 600];
    session_write_close();
    $challenge = rtrim(strtr(base64_encode(hash('sha256', $verifier, true)), '+/', '-_'), '=');
    return 'https://accounts.google.com/o/oauth2/v2/auth?' . http_build_query([
        'client_id' => $config[0], 'redirect_uri' => $config[2], 'scope' => PHOTO_DRIVE_SCOPE,
        'response_type' => 'code', 'access_type' => 'offline', 'prompt' => 'consent',
        'state' => $state, 'code_challenge' => $challenge, 'code_challenge_method' => 'S256',
    ], '', '&', PHP_QUERY_RFC3986);
}

function drive_finish_oauth(int $uid): void {
    $config = drive_required_config();
    drive_oauth_session($config);
    $flow = $_SESSION['drive_flow'] ?? null;
    $state = $_GET['state'] ?? '';
    if (!is_string($state) || !$flow || !hash_equals($flow['state'], $state)
        || $flow['uid'] !== $uid || $flow['expires'] < time()) {
        session_write_close();
        throw new PhotoDriveError('invalid_drive_state', 400);
    }
    unset($_SESSION['drive_flow']);
    session_write_close();
    if (isset($_GET['error'])) throw new PhotoDriveError('drive_declined', 400);
    $code = $_GET['code'] ?? '';
    if (!is_string($code) || $code === '' || strlen($code) > 4096) throw new PhotoDriveError('invalid_drive_state', 400);
    $tokens = drive_token_request($config, [
        'code' => $code, 'code_verifier' => $flow['verifier'], 'grant_type' => 'authorization_code', 'redirect_uri' => $config[2],
    ]);
    if (!in_array(PHOTO_DRIVE_SCOPE, explode(' ', (string)($tokens['scope'] ?? '')), true)
        || !is_string($tokens['refresh_token'] ?? null) || $tokens['refresh_token'] === '') {
        throw new PhotoDriveError('drive_consent_required', 400);
    }
    drive_with_lock($uid, static function (string $file) use ($uid, $config, $tokens): void {
        drive_store_connection($file, $uid, $config, drive_apply_tokens([], $tokens));
        drive_forget_backup($uid);
    });
}
