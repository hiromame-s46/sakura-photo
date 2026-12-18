<?php
/**
 * 所持枚数の自動バックアップ（Google Drive）
 *
 * Google Drive に接続済みの利用者の所持記録を、Drive の「櫻フォト/所持枚数」に
 * 「所持枚数_YYMMDD_HHMM.csv」（日本時間）として保存する。サーバーに入れないときでも
 * Drive から枚数を確かめられるようにするためのもので、利用者の設定は要らない。
 *
 * - 内容が前回と同じなら保存しない。変わっていても、前回から10分たつまでは待つ
 *   （呼び出し側には待つ秒数を返し、開いたままの画面が後でもう一度呼ぶ）。
 * - 櫻フォトが作ったバックアップだけを数え、新しい順に10個を残して古いものから消す。
 */
declare(strict_types=1);

require_once __DIR__ . '/holdings-write.php';
require_once __DIR__ . '/personal-holdings.php';
require_once __DIR__ . '/holdings-csv.php';

const PHOTO_BACKUP_FOLDER = '所持枚数';
const PHOTO_BACKUP_KEEP = 10;
const PHOTO_BACKUP_INTERVAL = 600;
const PHOTO_BACKUP_FORCE_INTERVAL = 60;

/** 保存するファイル名（例: 所持枚数_261218_1442.csv） */
function drive_backup_name(int $time): string {
    $at = (new DateTimeImmutable('@' . $time))->setTimezone(new DateTimeZone('Asia/Tokyo'));
    return PHOTO_BACKUP_FOLDER . '_' . $at->format('ymd_Hi') . '.csv';
}

/** 新しい順に並んだバックアップのうち、残す数を超えた古いものの ID */
function drive_backup_expired(array $files, int $keep = PHOTO_BACKUP_KEEP): array {
    usort($files, static fn(array $a, array $b) => strcmp((string)($b['createdTime'] ?? ''), (string)($a['createdTime'] ?? '')));
    $ids = [];
    foreach (array_slice($files, $keep) as $file) {
        if (drive_file_id($file['id'] ?? null)) $ids[] = $file['id'];
    }
    return $ids;
}

function drive_backup_read_state(int $uid): array {
    $raw = @file_get_contents(drive_backup_state_path($uid));
    $state = is_string($raw) ? json_decode($raw, true) : null;
    return is_array($state) ? $state : [];
}

function drive_backup_write_state(int $uid, array $state): void {
    $file = drive_backup_state_path($uid);
    $tmp = $file . '.' . bin2hex(random_bytes(6));
    if (@file_put_contents($tmp, json_encode($state, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)) === false) return;
    @chmod($tmp, 0600);
    if (!@rename($tmp, $file)) @unlink($tmp);
}

/** 「櫻フォト」の中の「所持枚数」フォルダ。無ければ作る */
function drive_backup_folder(int $uid, ?string $missing = null): string {
    // 保存先は毎回探し直す（ゴミ箱に移されたフォルダへ保存し続けないように）。保存は最短10分おきなので軽い
    $parent = drive_folder($uid);
    for ($attempt = 0; $attempt < 2; $attempt++) {
        $params = http_build_query([
            'q' => "name = '" . PHOTO_BACKUP_FOLDER . "' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and '$parent' in parents",
            'spaces' => 'drive', 'fields' => 'files(id)', 'orderBy' => 'createdTime', 'pageSize' => 10,
        ]);
        [$status, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '?' . $params);
        if ($status !== 200) throw new PhotoDriveError('drive_unavailable', 503);
        foreach ((json_decode($raw, true)['files'] ?? []) as $candidate) {
            if (drive_file_id($candidate['id'] ?? null) && $candidate['id'] !== $missing) {
                return $candidate['id'];
            }
        }
        [$status, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '?fields=id', ['Content-Type: application/json'],
            json_encode(['name' => PHOTO_BACKUP_FOLDER, 'mimeType' => 'application/vnd.google-apps.folder', 'parents' => [$parent]], JSON_THROW_ON_ERROR));
        $folder = json_decode($raw, true)['id'] ?? null;
        if ($status < 300 && drive_file_id($folder)) return $folder;
        // 「櫻フォト」フォルダ自体が消されていたら、作り直してもう一度
        if ($status !== 404) break;
        $parent = drive_folder($uid, $parent);
    }
    throw new PhotoDriveError('drive_unavailable', 503);
}

function drive_backup_upload(int $uid, string $folder, string $name, string $csv): int {
    $boundary = 'photos-' . bin2hex(random_bytes(18));
    $meta = json_encode(['name' => $name, 'mimeType' => 'text/csv', 'parents' => [$folder],
        'appProperties' => ['photos_owner' => (string)$uid, 'photos_backup' => 'holdings']], JSON_THROW_ON_ERROR);
    $body = "--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n$meta\r\n"
        . "--$boundary\r\nContent-Type: text/csv; charset=UTF-8\r\n\r\n$csv\r\n--$boundary--\r\n";
    [$status] = drive_request($uid, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
        ['Content-Type: multipart/related; boundary=' . $boundary], $body);
    return $status;
}

/** 櫻フォトが作ったバックアップを新しい順に10個残し、それより古いものを消す */
function drive_backup_prune(int $uid, string $folder): void {
    $params = http_build_query([
        'q' => "'$folder' in parents and trashed = false and appProperties has { key='photos_backup' and value='holdings' }",
        'spaces' => 'drive', 'fields' => 'files(id,createdTime)', 'orderBy' => 'createdTime desc', 'pageSize' => 100,
    ]);
    [$status, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '?' . $params);
    if ($status !== 200) return;
    foreach (drive_backup_expired(json_decode($raw, true)['files'] ?? []) as $id) {
        drive_request($uid, PHOTO_DRIVE_FILES . '/' . rawurlencode($id), [], null, 131072, 'DELETE');
    }
}

/**
 * 必要ならバックアップを保存する。戻り値の status:
 * saved / unchanged / pending（retry_after 秒後にもう一度）/ empty / busy / not_connected / not_configured
 */
function drive_backup(int $uid, bool $force = false): array {
    if (!drive_config()) return ['status' => 'not_configured'];
    if (!is_file(app_root() . '/.data/drive/' . $uid . '.enc')) return ['status' => 'not_connected'];
    $lockFile = app_root() . '/.data/drive/' . $uid . '.backup.lock';
    $lock = @fopen($lockFile, 'c');
    if (!$lock) throw new PhotoDriveError('drive_unavailable', 503);
    @chmod($lockFile, 0600);
    try {
        // 別の画面が保存中なら、その結果に任せる
        if (!flock($lock, LOCK_EX | LOCK_NB)) return ['status' => 'busy'];
        $state = drive_backup_read_state($uid);
        $last = (int)($state['at'] ?? 0);
        $holdings = collection_list(db(), $uid);
        if (!$holdings && !$last) return ['status' => 'empty'];
        $csv = collection_csv($holdings);
        $hash = hash('sha256', $csv);
        if (hash_equals((string)($state['hash'] ?? ''), $hash)) return ['status' => 'unchanged', 'at' => $last ?: null];
        $wait = $last + ($force ? PHOTO_BACKUP_FORCE_INTERVAL : PHOTO_BACKUP_INTERVAL) - time();
        if ($wait > 0) return ['status' => 'pending', 'retry_after' => $wait, 'at' => $last];

        $now = time();
        $name = drive_backup_name($now);
        $folder = drive_backup_folder($uid);
        $status = drive_backup_upload($uid, $folder, $name, $csv);
        if ($status === 404) {
            // 保存先のフォルダが消されていた
            $folder = drive_backup_folder($uid, $folder);
            $status = drive_backup_upload($uid, $folder, $name, $csv);
        }
        if ($status >= 300) throw new PhotoDriveError('drive_unavailable', 503);
        drive_backup_write_state($uid, ['hash' => $hash, 'at' => $now, 'name' => $name]);
        try { drive_backup_prune($uid, $folder); } catch (PhotoDriveError $error) { /* 次の保存で消す */ }
        return ['status' => 'saved', 'at' => $now, 'name' => $name];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}
