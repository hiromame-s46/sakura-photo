<?php
/**
 * ログイン状態 API
 *
 * サーバー上では Buddies Account と共通セッション（Cookie: sakulabo_token）を使う。
 * ログイン／ログアウトの実行自体は account 側の API が担う:
 *   POST ../account/api.php?action=auth_login   {username, password}
 *   POST ../account/api.php?action=auth_logout
 * （パスキー・メール 2 段階認証は account/login-bridge.js が処理する）
 * このエンドポイントは「今ログインしているか」だけを返す。
 *
 * GET /api/auth.php?action=me
 * ローカル開発環境（共通 lib が無い場合）だけ login/logout のスタブも提供する。
 */
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';

$b = ($_SERVER['REQUEST_METHOD'] === 'POST') ? json_post(8192) : [];
$action = $_GET['action'] ?? ($b['action'] ?? '');

if ($action === 'me') {
    if (account_mode()) {
        $u = current_account_user();
        if ($u) check_photo_access((int)$u['id']);
        if (!$u) json_out(['logged_in' => false, 'invite_only' => photo_invite_only(), 'account_mode' => true]);
        json_out([
            'logged_in' => true,
            'account_mode' => true,
            'user' => [
                'id' => (int)$u['id'],
                'username' => $u['username'],
                'display_name' => $u['display_name'] ?? $u['username'],
                'user_icon' => $u['user_icon'] ?? null,
                'verified' => !empty($u['verified']),
                'photos_admin' => photo_is_admin((int)$u['id']),
            ],
        ]);
    }
    $uid = current_user_id();
    if ($uid === null) json_out(['logged_in' => false, 'invite_only' => photo_invite_only(), 'account_mode' => false]);
    $stmt = db()->prepare('SELECT id, username FROM users WHERE id = :id');
    $stmt->execute([':id' => $uid]);
    $u = $stmt->fetch();
    $u['photos_admin'] = photo_is_admin($uid);
    json_out(['logged_in' => true, 'account_mode' => false, 'user' => $u]);
}

if (account_mode()) {
    // ログイン/ログアウトは Buddies Account 側で行う
    json_out(['error' => 'use_account_api'], 400);
}

if (!dev_auth_enabled()) json_out(['error' => 'unauthorized'], 401);
if ($_SERVER['REQUEST_METHOD'] !== 'POST') json_out(['error' => 'method_not_allowed'], 405);

if ($action === 'login') {
    $stmt = db()->prepare('SELECT id, password_hash FROM users WHERE username = :u');
    $stmt->execute([':u' => (string)($b['username'] ?? '')]);
    $u = $stmt->fetch();
    if (!$u || !password_verify((string)($b['password'] ?? ''), $u['password_hash'])) {
        json_out(['error' => 'invalid_credentials'], 401);
    }
    session_boot();
    session_regenerate_id(true);
    $_SESSION['uid'] = (int)$u['id'];
    check_photo_access((int)$u['id']);
    json_out(['ok' => true, 'user_id' => (int)$u['id']]);
}

if ($action === 'logout') {
    session_boot();
    $_SESSION = [];
    session_destroy();
    json_out(['ok' => true]);
}

json_out(['error' => 'unknown_action'], 400);
