<?php
declare(strict_types=1);

function photo_is_admin(?int $id): bool {
    return $id === 1 && (account_mode() || (dev_auth_enabled() && env('PHOTOS_DEV_ADMIN') === '1'));
}

// Identity alone is enough to read one's own suspension or redeem an invitation.
// All regular photo APIs must use current_user_id / require_user_id instead.
function photo_identity(): ?int {
    if (account_mode()) return current_account_user()['id'] ?? null;
    if (!dev_auth_enabled()) return null;
    session_boot();
    return isset($_SESSION['uid']) ? (int)$_SESSION['uid'] : null;
}

function photo_query(string $sql, array $values = []): PDOStatement {
    $stmt = db()->prepare($sql);
    $stmt->execute($values);
    return $stmt;
}

function photo_access_setup(): void {
    $pdo = db();
    ensure_photo_suspensions($pdo);
    $mysql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
    $cols = $mysql
        ? $pdo->query('SHOW COLUMNS FROM photo_suspensions')->fetchAll(PDO::FETCH_COLUMN)
        : $pdo->query('PRAGMA table_info(photo_suspensions)')->fetchAll(PDO::FETCH_COLUMN, 1);
    foreach (['case_id'=>'CHAR(32)', 'expires_at'=>'BIGINT', 'notice'=>'TEXT'] as $name=>$type) {
        if (in_array($name, $cols, true)) continue;
        try { $pdo->exec("ALTER TABLE photo_suspensions ADD COLUMN $name $type"); }
        catch (PDOException $e) {
            if ($e->getCode() !== '42S21' && !str_contains($e->getMessage(),'duplicate column name')) throw $e;
        }
    }
    // The original reason was explicitly private, so never copy it into notice.
    foreach ($pdo->query('SELECT user_id FROM photo_suspensions WHERE case_id IS NULL')->fetchAll(PDO::FETCH_COLUMN) as $uid) {
        photo_query('UPDATE photo_suspensions SET case_id=? WHERE user_id=? AND case_id IS NULL',[bin2hex(random_bytes(16)), $uid]);
    }
    $pdo->exec('CREATE TABLE IF NOT EXISTS photo_invitations (
        code_hash CHAR(64) PRIMARY KEY, suffix CHAR(4) NOT NULL, created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL, used_by BIGINT UNIQUE, used_at BIGINT, revoked_at BIGINT
    )');
    $pdo->exec('CREATE TABLE IF NOT EXISTS photo_appeals (
        case_id CHAR(32) PRIMARY KEY, user_id BIGINT NOT NULL, notice TEXT NOT NULL,
        message TEXT NOT NULL, submitted_at BIGINT NOT NULL, expires_at BIGINT,
        decision VARCHAR(16), reply TEXT, reviewed_at BIGINT
    )');
    $pdo->exec('CREATE TABLE IF NOT EXISTS photo_access_settings (id INTEGER PRIMARY KEY, invite_only INTEGER NOT NULL)');
    $pdo->exec(($mysql ? 'INSERT IGNORE' : 'INSERT OR IGNORE').' INTO photo_access_settings (id,invite_only) VALUES (1,0)');
}

function photo_invite_only(): bool {
    static $mode = null;
    if ($mode !== null) return $mode;
    $sql = 'SELECT invite_only FROM photo_access_settings WHERE id=1';
    try { $value = photo_query($sql)->fetchColumn(); }
    catch (PDOException $e) {
        if ($e->getCode() !== '42S02' && !str_contains($e->getMessage(), 'no such table: photo_access_settings')) throw $e;
        $value = false;
    }
    if ($value === false) {
        photo_access_setup();
        $value = photo_query($sql)->fetchColumn();
        if ($value === false) throw new RuntimeException('Access configuration unavailable');
    }
    return $mode = (bool)$value;
}

function photo_active_ban(int $uid): ?array {
    return photo_query('SELECT * FROM photo_suspensions WHERE user_id=? AND (expires_at IS NULL OR expires_at>?)', [$uid,time()])->fetch() ?: null;
}

function photo_needs_code(int $uid): bool {
    return photo_invite_only() && !photo_is_admin($uid)
        && !photo_query('SELECT 1 FROM photo_invitations WHERE used_by=?', [$uid])->fetchColumn();
}

function check_photo_access(int $uid): void {
    if (photo_is_admin($uid)) return;
    photo_invite_only();
    if (photo_active_ban($uid)) json_out(['error'=>'photos_suspended'],403);
    if (photo_needs_code($uid)) json_out(['error'=>'photos_invitation_required'],403);
}

function photo_redeem(int $uid, string $input): void {
    if (!photo_needs_code($uid) || photo_active_ban($uid)) throw new DomainException('ページを開き直してください。');
    $code = strtoupper(str_replace(['-', ' '], '', trim($input)));
    $now = time();
    $stmt = photo_query('UPDATE photo_invitations SET used_by=?,used_at=?
        WHERE code_hash=? AND used_by IS NULL AND revoked_at IS NULL AND expires_at>?',
        [$uid,$now,hash('sha256',$code),$now]);
    if (!$stmt->rowCount()) throw new DomainException('コードが違うか、使用済み・期限切れです。');
}

function photo_submit_appeal(int $uid, string $case, string $message): void {
    $message = trim($message);
    if ($message === '' || mb_strlen($message)>1500) throw new DomainException('申し立て内容を1〜1500文字で入力してください。');
    $now = time();
    $stmt = photo_query("INSERT INTO photo_appeals (case_id,user_id,notice,message,submitted_at,expires_at)
        SELECT case_id,user_id,COALESCE(notice,''),?,?,expires_at FROM photo_suspensions
        WHERE user_id=? AND case_id=? AND (expires_at IS NULL OR expires_at>?)
        AND NOT EXISTS (SELECT 1 FROM photo_appeals WHERE case_id=?)", [$message,$now,$uid,$case,$now,$case]);
    if (!$stmt->rowCount()) throw new DomainException('すでに送信済みか、停止の状態が変わりました。');
}
