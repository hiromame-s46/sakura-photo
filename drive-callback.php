<?php
/**
 * Google Drive 接続の認可コールバック
 * Google Cloud 側で、この URL が OAuth クライアントの承認済みリダイレクト URI に
 * 登録済みであることが前提（2026-12-07 登録済み）。
 *
 * 成功・失敗とも設定画面（/satellite/photos/settings）へ戻す。
 * 失敗理由の詳細はサーバーログにのみ残し、画面には汎用のコードだけを渡す。
 */
declare(strict_types=1);
header('Referrer-Policy: no-referrer');
header('Cache-Control: no-store');
require __DIR__ . '/api/bootstrap.php';
require __DIR__ . '/api/drive-lib.php';

function drive_cb_redirect(string $result): never {
    header('Location: ' . drive_origin() . '/satellite/photos/settings?drive=' . rawurlencode($result), true, 302);
    exit;
}

try {
    if (!drive_configured()) drive_cb_redirect('not_configured');
    if (!empty($_GET['error'])) {
        error_log('[photos drive] callback oauth error: ' . (string)$_GET['error']);
        drive_cb_redirect('cancelled');
    }
    $uid = current_user_id();
    if ($uid === null) drive_cb_redirect('login_required');

    $pdo = db();
    drive_schema($pdo);
    $state = (string)($_GET['state'] ?? '');
    $code = (string)($_GET['code'] ?? '');
    if ($state === '' || $code === '' || strlen($code) > 8192) drive_cb_redirect('invalid');

    $s = $pdo->prepare('SELECT * FROM photos_drive_states WHERE state_hash = :h');
    $s->execute([':h' => hash('sha256', $state)]);
    $row = $s->fetch();
    // state は一度きり。成否にかかわらず消費する
    $pdo->prepare('DELETE FROM photos_drive_states WHERE state_hash = :h')->execute([':h' => hash('sha256', $state)]);
    if (!$row || (int)$row['user_id'] !== $uid || (int)$row['expires_at'] < time()) {
        error_log('[photos drive] callback state mismatch');
        drive_cb_redirect('invalid');
    }
    $verifier = drive_decrypt($row['verifier_enc'] ?? null);
    if ($verifier === null) drive_cb_redirect('invalid');

    $tokens = drive_token_post([
        'client_id' => drive_client_id(),
        'client_secret' => drive_client_secret(),
        'code' => $code,
        'code_verifier' => $verifier,
        'grant_type' => 'authorization_code',
        'redirect_uri' => drive_redirect_uri(),
    ]);
    if ($tokens['status'] !== 200 || empty($tokens['json']['access_token'])) {
        error_log('[photos drive] callback token exchange failed: ' . ($tokens['json']['error'] ?? $tokens['status']));
        drive_cb_redirect('error');
    }
    $accessToken = (string)$tokens['json']['access_token'];
    $refreshToken = (string)($tokens['json']['refresh_token'] ?? '');
    if ($refreshToken === '') {
        // prompt=consent を付けているため通常は返る。返らない場合は接続を成立させない
        error_log('[photos drive] callback: no refresh token returned');
        drive_cb_redirect('no_refresh');
    }

    // 接続先アカウントの識別（sub / email）。userinfo が失敗したら id_token のクレームで代替する
    $sub = null;
    $email = null;
    try {
        $info = drive_http_json('GET', 'https://openidconnect.googleapis.com/v1/userinfo', $accessToken, null, [], 20);
        if ($info['status'] === 200) {
            $sub = isset($info['json']['sub']) ? (string)$info['json']['sub'] : null;
            $email = isset($info['json']['email']) ? (string)$info['json']['email'] : null;
        }
    } catch (Throwable $e) {
        error_log('[photos drive] userinfo failed: ' . $e->getMessage());
    }
    if ($sub === null && !empty($tokens['json']['id_token'])) {
        $parts = explode('.', (string)$tokens['json']['id_token']);
        if (count($parts) === 3) {
            $claims = json_decode(base64_decode(strtr($parts[1], '-_', '+/')) ?: '', true);
            if (is_array($claims)) {
                $sub = isset($claims['sub']) ? (string)$claims['sub'] : null;
                $email = isset($claims['email']) ? (string)$claims['email'] : null;
            }
        }
    }

    drive_save_connection($pdo, $uid, $sub, $email, $refreshToken);

    // 初回接続時に「櫻フォト」フォルダを作る（失敗しても接続は成立させ、作成は保存時に再試行する）
    try {
        drive_ensure_folder($pdo, $uid, $accessToken);
    } catch (Throwable $e) {
        error_log('[photos drive] folder ensure failed: ' . $e->getMessage());
        drive_cb_redirect('connected_folder_pending');
    }
    drive_cb_redirect('connected');
} catch (Throwable $e) {
    error_log('[photos drive] callback failed: ' . $e->getMessage());
    drive_cb_redirect('error');
}
