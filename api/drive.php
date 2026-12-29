<?php
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
require __DIR__ . '/drive-lib.php';
require __DIR__ . '/personal-holdings.php';
$uid = require_user_id();
if (isset($_SERVER['HTTP_X_PHOTOS_ACCOUNT']) && $_SERVER['HTTP_X_PHOTOS_ACCOUNT'] !== (string)$uid) {
    json_out(['error' => 'account_changed'], 409);
}

/** Small rendition for list views: long edge <= 512px as WebP (JPEG fallback).
 *  Returns [bytes, mime] or null when GD is unavailable / decoding fails,
 *  in which case the caller serves the original bytes. */
function photo_drive_thumb(string $data, int $edge = 512, int $quality = 82): ?array
{
    if (!function_exists('imagecreatefromstring') || !function_exists('imagewebp')) return null;
    $src = @imagecreatefromstring($data);
    if ($src === false) return null;
    $w = imagesx($src);
    $h = imagesy($src);
    $long = max($w, $h);
    if ($long <= $edge) return null; // already small: serve the original
    $scale = $edge / $long;
    $nw = max(1, (int) round($w * $scale));
    $nh = max(1, (int) round($h * $scale));
    $dst = imagecreatetruecolor($nw, $nh);
    if ($dst === false) return null;
    imagealphablending($dst, false);
    imagesavealpha($dst, true);
    $copied = imagecopyresampled($dst, $src, 0, 0, 0, 0, $nw, $nh, $w, $h);
    if (!$copied) return null;
    ob_start();
    $ok = imagewebp($dst, null, $quality);
    $out = ob_get_clean();
    if (!$ok || $out === '' || $out === false) return null;
    return [$out, 'image/webp'];
}

try {
    $action = $_GET['action'] ?? 'status';
    if ($action === 'status' && $_SERVER['REQUEST_METHOD'] === 'GET') {
        if (!drive_config()) json_out(['configured' => false, 'connected' => false]);
        try { drive_connection($uid); }
        catch (PhotoDriveError $error) {
            if ($error->getMessage() !== 'drive_required') throw $error;
            json_out(['configured' => true, 'connected' => false]);
        }
        $backup = (int)(json_decode((string)@file_get_contents(drive_backup_state_path($uid)), true)['at'] ?? 0);
        json_out(['configured' => true, 'connected' => true, 'backup_at' => $backup ?: null]);
    }

    if ($action === 'image' && $_SERVER['REQUEST_METHOD'] === 'GET') {
        $id = $_GET['id'] ?? '';
        if (!drive_file_id($id)) json_out(['error' => 'invalid_drive_image'], 400);
        $holding = db()->prepare('SELECT 1 FROM holdings WHERE user_id = ? AND vault_image_id = ? LIMIT 1');
        $holding->execute([$uid, 'drive:' . $id]);
        if (!$holding->fetchColumn() && !owns_personal_image(db(), $uid, 'drive:' . $id)) {
            json_out(['error' => 'not_found'], 404);
        }
        // Drive file IDs are reserved per upload and the bytes stored under an
        // ID never change (uploads create the file once; replacing a photo
        // reserves a new ID), so a browser copy keyed by this URL stays valid.
        // The ETag is derived from the ID alone, which lets revalidation be
        // answered here without a Drive round trip.
        // size=thumb returns a small rendition (long edge <= 512px, WebP) so
        // list views on mobile do not download every full-size original.
        $thumb = ($_GET['size'] ?? '') === 'thumb';
        $etag = '"drive-' . $id . ($thumb ? '-t512' : '') . '"';
        header('Cache-Control: private, max-age=604800, immutable');
        header('ETag: ' . $etag);
        header('X-Content-Type-Options: nosniff');
        $ifNoneMatch = trim($_SERVER['HTTP_IF_NONE_MATCH'] ?? '');
        if ($ifNoneMatch === '*') $ifNoneMatch = $etag;
        if (str_starts_with($ifNoneMatch, 'W/')) $ifNoneMatch = trim(substr($ifNoneMatch, 2));
        if ($ifNoneMatch === $etag) {
            http_response_code(304);
            exit;
        }
        [$status, $data] = drive_request($uid, PHOTO_DRIVE_FILES . '/' . rawurlencode($id) . '?alt=media', [], null, PHOTO_DRIVE_MAX_IMAGE);
        $mime = $status === 200 ? (@getimagesizefromstring($data)['mime'] ?? '') : '';
        if (!in_array($mime, ['image/jpeg', 'image/png', 'image/webp'], true)) json_out(['error' => 'not_found'], 404);
        if ($thumb) {
            $rendition = photo_drive_thumb($data);
            if ($rendition !== null) [$data, $mime] = $rendition;
        }
        header('Content-Type: ' . $mime);
        echo $data;
        exit;
    }

    if ($action === 'upload') {
        if ($_SERVER['REQUEST_METHOD'] !== 'POST') json_out(['error' => 'method_not_allowed'], 405);
        if (($_SERVER['HTTP_X_PHOTOS_DRIVE_UPLOAD'] ?? '') !== '1'
            || !in_array($_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin', ['same-origin', 'none'], true)) {
            json_out(['error' => 'forbidden_origin'], 403);
        }
        $id = $_POST['id'] ?? '';
        $file = $_FILES['image'] ?? [];
        $filename = $_POST['filename'] ?? '';
        if (in_array($file['error'] ?? null, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)
            || (int)($_SERVER['CONTENT_LENGTH'] ?? 0) > PHOTO_DRIVE_MAX_IMAGE + 65536
            || (int)($file['size'] ?? 0) > PHOTO_DRIVE_MAX_IMAGE) json_out(['error' => 'too_large'], 413);
        if (!drive_file_id($id) || !is_string($filename) || strlen($filename) > 1200
            || ($file['error'] ?? null) !== UPLOAD_ERR_OK || !is_uploaded_file($file['tmp_name'])) {
            json_out(['error' => 'invalid_drive_image'], 400);
        }
        $image = file_get_contents($file['tmp_name']);
        $mime = $image === false ? '' : (@getimagesizefromstring($image)['mime'] ?? '');
        $extensions = ['image/jpeg' => 'jpg', 'image/png' => 'png', 'image/webp' => 'webp'];
        if (!isset($extensions[$mime])) json_out(['error' => 'invalid_drive_image'], 400);
        $name = trim(str_replace(str_split('\\/:*?"<>|'), '_', $filename));
        drive_upload($uid, $id, ($name ?: 'photo') . '.' . $extensions[$mime], $image, $mime);
        json_out(['ok' => true]);
    }

    $body = json_post(8192);
    if ($action === 'compact') {
        if (!function_exists('imagewebp')) json_out(['error' => 'unsupported'], 503);
        if (session_status() === PHP_SESSION_ACTIVE) session_write_close();
        $pdo = db();
        $tables = ['holdings', 'personal_holdings'];
        $id = $body['id'] ?? null;
        if ($id !== null && !drive_file_id($id)) json_out(['error' => 'invalid_drive_image'], 400);
        $refs = [];
        foreach ($tables as $table) {
            $sql = "SELECT DISTINCT vault_image_id FROM $table WHERE user_id=? AND vault_image_id " .
                ($id === null ? "LIKE 'drive:%'" : '= ?');
            $query = $pdo->prepare($sql);
            $query->execute($id === null ? [$uid] : [$uid, 'drive:' . $id]);
            foreach ($query->fetchAll(PDO::FETCH_COLUMN) as $ref) {
                if (str_starts_with($ref, 'drive:') && drive_file_id(substr($ref, 6))) $refs[] = substr($ref, 6);
            }
        }
        if ($id === null) json_out(['ids' => array_values(array_unique($refs))]);
        if (!in_array($id, $refs, true)) json_out(['saved' => 0]);
        drive_check_image($id, $uid);
        $download = static function ($key) use ($uid) {
            [$code, $bytes] = drive_request($uid, PHOTO_DRIVE_FILES . '/' . $key . '?alt=media', [], null, PHOTO_DRIVE_MAX_IMAGE);
            if ($code !== 200) throw new PhotoDriveError('drive_unavailable', 503);
            return $bytes;
        };
        $source = $download($id);
        $size = @getimagesizefromstring($source);
        if (!$size || $size[0]*$size[1] > 16000000 || max($size[0], $size[1]) <= 1024) json_out(['saved' => 0]);
        $small = photo_drive_thumb($source, 1024, 55)[0] ?? null;
        if (!$small || strlen($small) >= strlen($source)) json_out(['saved' => 0]);
        [$code, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '/generateIds?count=1&space=drive');
        $new = json_decode($raw, true)['ids'][0] ?? null;
        if ($code !== 200 || !drive_file_id($new) || $new === $id) throw new PhotoDriveError('drive_unavailable', 503);
        drive_upload($uid, $new, 'photo-' . $new . '.webp', $small, 'image/webp');
        drive_check_image($new, $uid);
        $copy = $download($new);
        if ($copy !== $small || !($decoded = @imagecreatefromstring($copy)) ||
            max(imagesx($decoded), imagesy($decoded)) !== 1024) throw new PhotoDriveError('drive_unavailable', 503);

        // Never overwrite media. Only switch still-current references together.
        [$status, $details] = drive_request($uid, PHOTO_DRIVE_FILES . '/' . $id . '?fields=md5Checksum');
        if ($status !== 200 || (json_decode($details, true)['md5Checksum'] ?? '') !== md5($source)) {
            throw new PhotoDriveError('source_changed', 409);
        }
        $pdo->beginTransaction();
        try {
            $changed = 0;
            foreach ($tables as $table) {
                $swap = $pdo->prepare("UPDATE $table SET vault_image_id=?, updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND vault_image_id=?");
                $swap->execute(['drive:' . $new, $uid, 'drive:' . $id]);
                $changed += $swap->rowCount();
            }
            if (!$changed) {
                $pdo->rollBack();
                json_out(['saved' => 0]);
            }
            $pdo->commit();
        } catch (Throwable $error) {
            if ($pdo->inTransaction()) $pdo->rollBack();
            throw $error;
        }
        // Cleanup failure must leave both copies, never hard-delete.
        $kept = true;
        try {
            [$code, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '/' . $id . '?fields=md5Checksum,ownedByMe');
            $meta = json_decode($raw, true);
            if ($code === 200 && !empty($meta['ownedByMe']) && ($meta['md5Checksum'] ?? '') === md5($source)) {
                [$code] = drive_request($uid, PHOTO_DRIVE_FILES . '/' . $id, ['Content-Type: application/json'], '{"trashed":true}', 131072, 'PATCH');
                $kept = $code !== 200;
            }
        } catch (PhotoDriveError $ignored) {}
        json_out(['saved' => strlen($source)-strlen($copy), 'kept' => $kept]);
    }

    if ($action === 'backup') {
        require __DIR__ . '/drive-backup.php';
        json_out(drive_backup($uid, ($body['force'] ?? false) === true));
    }
    if ($action === 'start') {
        require __DIR__ . '/drive-oauth.php';
        json_out(['url' => drive_begin_oauth($uid)]);
    }
    if ($action === 'disconnect') {
        drive_with_lock($uid, static function (string $file) use ($uid): void {
            if (is_file($file) && !unlink($file)) throw new PhotoDriveError('drive_unavailable', 503);
            drive_forget_backup($uid);
        });
        json_out(['connected' => false]);
    }
    if ($action === 'reserve') {
        [$status, $raw] = drive_request($uid, PHOTO_DRIVE_FILES . '/generateIds?count=1&space=drive');
        $id = json_decode($raw, true)['ids'][0] ?? null;
        if ($status !== 200 || !drive_file_id($id)) throw new PhotoDriveError('drive_unavailable', 503);
        json_out(['id' => $id]);
    }
    json_out(['error' => 'not_found'], 404);
} catch (PhotoDriveError $error) {
    json_out(['error' => $error->getMessage()], $error->getCode());
}
