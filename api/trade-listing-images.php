<?php
declare(strict_types=1);

require_once __DIR__ . '/trade-exchange-images.php';

function listing_image_catalog_ids(PDO $pdo, string $token): array {
    $stmt = $pdo->prepare('SELECT catalog_id FROM trade_listing_images WHERE listing_token = ?');
    $stmt->execute([$token]);
    return array_map('intval', $stmt->fetchAll(PDO::FETCH_COLUMN));
}

/* ===== 募集画像の閲覧保護 =====
 * 原本は募集の所有者にだけ返す。第三者へは短命署名つき URL でのみ、
 * 縮小した閲覧用レンディション（拡大表示用は閲覧者の透かし入り）を返す。
 * 署名が無い・期限切れの直リンクは使えない。 */

const TRADE_IMAGE_SIG_TTL = 3600;

function trade_image_sign_key(): string {
    static $key = null;
    if ($key !== null) return $key;
    $pepper = env('PEPPER_' . strtoupper(env('PEPPER_CURRENT', 'v1')));
    if ($pepper !== '') return $key = hash('sha256', 'photos-trade-img-sign:' . $pepper, true);
    // ローカル開発用: Web ルート外の .data に置くインストール固有の秘密
    $path = app_root() . '/.data/trade-image-sign.key';
    $raw = @file_get_contents($path);
    if (!is_string($raw) || strlen($raw) < 32) {
        $raw = random_bytes(32);
        @file_put_contents($path, $raw, LOCK_EX);
        @chmod($path, 0600);
    }
    return $key = $raw;
}

function trade_image_signature(string $token, int $exp): string {
    return hash_hmac('sha256', $token . '|' . $exp, trade_image_sign_key());
}

/** 募集 payload に添える、閲覧用 URL の署名材料 */
function trade_image_access(string $token): array {
    // 期限を30分刻みに丸める。毎回 time()+TTL だと一覧を読み直すたびに URL が変わり、
    // ブラウザの画像キャッシュが一切効かない。丸めても有効期間は30〜60分で TTL 以内。
    $bucket = intdiv(TRADE_IMAGE_SIG_TTL, 2);
    $exp = (intdiv(time(), $bucket) + 2) * $bucket;
    return ['img_exp' => $exp, 'img_sig' => trade_image_signature($token, $exp)];
}

function trade_image_signature_valid(string $token): bool {
    $exp = filter_var($_GET['exp'] ?? null, FILTER_VALIDATE_INT);
    $sig = $_GET['sig'] ?? null;
    if (!$exp || $exp < time() || !is_string($sig)) return false;
    return hash_equals(trade_image_signature($token, (int)$exp), $sig);
}

/** 透かしに入れる閲覧者の識別（ログイン中は user_id、ゲストは IP 由来の短いハッシュ） */
function trade_image_viewer_label(?int $uid): string {
    $date = (new DateTimeImmutable('now', new DateTimeZone('Asia/Tokyo')))->format('Y-m-d');
    if ($uid !== null) return 'viewer ' . $uid . ' - ' . $date;
    return 'guest ' . substr(hash('sha256', ($_SERVER['REMOTE_ADDR'] ?? '') . '|' . $date), 0, 8) . ' - ' . $date;
}

function trade_image_watermark(GdImage $img, string $label): void {
    $font = '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf';
    if (!function_exists('imagettftext') || !is_file($font)) return;
    imagealphablending($img, true);
    $text = 'SAKURA PHOTO - ' . $label;
    $size = max(13, (int)round(imagesx($img) / 42));
    $dark = imagecolorallocatealpha($img, 0, 0, 0, 94);
    $light = imagecolorallocatealpha($img, 255, 255, 255, 94);
    $box = imagettfbbox($size, 0, $font, $text);
    $stepX = abs($box[2] - $box[0]) + 72;
    $stepY = (abs($box[7] - $box[1]) + 60) * 2;
    for ($y = 0; $y < imagesy($img) + $stepY; $y += $stepY) {
        for ($x = -40; $x < imagesx($img) + $stepX; $x += $stepX) {
            imagettftext($img, $size, -24, $x + 1, $y + 1, $dark, $font, $text);
            imagettftext($img, $size, -24, $x, $y, $light, $font, $text);
        }
    }
}

/** 閲覧用レンディションを作る。失敗時は null（原本へのフォールバックは呼び出し側で所有者だけに限る） */
function trade_image_rendition(string $webp, int $maxDim, int $quality, ?string $watermark): ?string {
    if (!function_exists('imagecreatefromstring') || !function_exists('imagewebp')) return null;
    $src = @imagecreatefromstring($webp);
    if ($src === false) return null;
    $width = imagesx($src);
    $height = imagesy($src);
    $scale = min(1.0, $maxDim / max($width, $height));
    $newWidth = max(1, (int)round($width * $scale));
    $newHeight = max(1, (int)round($height * $scale));
    $dst = imagecreatetruecolor($newWidth, $newHeight);
    imagealphablending($dst, false);
    imagesavealpha($dst, true);
    imagecopyresampled($dst, $src, 0, 0, 0, 0, $newWidth, $newHeight, $width, $height);
    imagedestroy($src);
    if ($watermark !== null) trade_image_watermark($dst, $watermark);
    ob_start();
    $ok = @imagewebp($dst, null, $quality);
    $out = ob_get_clean();
    imagedestroy($dst);
    return $ok && is_string($out) && $out !== '' ? $out : null;
}

function download_listing_image(PDO $pdo, string $today): never {
    $token = exchange_token($_GET['token'] ?? null);
    $id = trade_image_catalog_id($_GET['catalog_id'] ?? null);
    $kind = $_GET['kind'] ?? 'thumb';
    if (!in_array($kind, ['thumb', 'full', 'orig'], true)) $kind = 'thumb';
    $stmt = $pdo->prepare('SELECT user_id, payload FROM trade_listings WHERE token = ? AND (live_date IS NULL OR live_date >= ?)');
    $stmt->execute([$token, $today]);
    $row = $stmt->fetch();
    if (!$row) json_out(['error' => 'not_found'], 404);
    $listing = json_decode($row['payload'], true, 512, JSON_THROW_ON_ERROR);
    if (!empty($listing['paused']) || !in_array($id, array_map('intval', array_column($listing['give'], 'catalog_id')), true)) {
        json_out(['error' => 'not_found'], 404);
    }
    $uid = current_user_id();
    $owner = $uid !== null && $uid === (int)$row['user_id'];
    if (!$owner && !trade_image_signature_valid($token)) {
        json_out(['error' => 'forbidden'], 403);
    }
    if (!$owner) {
        require_once __DIR__ . '/trade-plans.php';
        $ownerId = (int)$row['user_id'];
        $visible = listing_with_plans($listing, plans_commitments_map($pdo, [$ownerId])[$ownerId] ?? []);
        if (!in_array($id, array_map('intval', array_column($visible['give'], 'catalog_id')), true)) {
            json_out(['error' => 'not_found'], 404);
        }
    }
    $image = $pdo->prepare('SELECT webp FROM trade_listing_images WHERE listing_token = ? AND catalog_id = ?');
    $image->execute([$token, $id]);
    $stored = $image->fetchColumn();
    if (!is_string($stored)) json_out(['error' => 'not_found'], 404);
    $load = static function () use ($stored, $row): string {
        return load_trade_image($stored, (int)$row['user_id']) ?? json_out(['error' => 'not_found'], 404);
    };
    if ($kind === 'orig') {
        // 原本は所有者だけに返す。第三者には保存用の応答を一切返さない
        if (!$owner) json_out(['error' => 'forbidden'], 403);
        $webp = $load();
        header('Content-Type: ' . trade_image_content_type($webp));
        header('X-Content-Type-Options: nosniff');
        header('Cache-Control: private, no-store');
        echo $webp;
        exit;
    }
    $watermark = $kind === 'full' && !$owner ? trade_image_viewer_label($uid) : null;
    // ETag が合えばレンディション生成（GD の縮小・透かし）を省いて 304 を返す。
    // 透かし入りは閲覧者ラベル（日付含む）を鍵に含めるので、別人の応答とは一致しない。
    $etag = '"' . substr(hash('sha256', $stored . '|' . $kind . '|' . ($watermark ?? '')), 0, 32) . '"';
    $exp = filter_var($_GET['exp'] ?? null, FILTER_VALIDATE_INT);
    $maxAge = $exp ? max(0, min(1800, (int)$exp - time())) : 300;
    header('ETag: ' . $etag);
    header('Cache-Control: private, max-age=' . $maxAge);
    if (trim($_SERVER['HTTP_IF_NONE_MATCH'] ?? '') === $etag) {
        http_response_code(304);
        exit;
    }
    $webp = $load();
    $bytes = $kind === 'full'
        ? trade_image_rendition($webp, 1280, 82, $watermark)
        : trade_image_rendition($webp, 560, 72, null);
    if ($bytes === null) {
        if (!$owner) json_out(['error' => 'not_found'], 404);
        $bytes = $webp;
    }
    header('Content-Type: ' . trade_image_content_type($bytes));
    header('X-Content-Type-Options: nosniff');
    echo $bytes;
    exit;
}

/** 募集に載せた画像を取り下げる（自分の募集の分だけ）。catalog_id を省くと全部 */
function unshare_listing_images(PDO $pdo, int $uid, array $body): never {
    $token = exchange_token($body['token'] ?? null);
    $sql = 'DELETE FROM trade_listing_images WHERE listing_token = ? AND owner_id = ?';
    $params = [$token, $uid];
    if (isset($body['catalog_id'])) { $sql .= ' AND catalog_id = ?'; $params[] = trade_image_catalog_id($body['catalog_id']); }
    $stmt = $pdo->prepare($sql);
    $stmt->execute($params);
    json_out(['ok' => true, 'removed' => $stmt->rowCount()]);
}

function share_listing_image(PDO $pdo, int $uid, array $body, string $today): never {
    $token = exchange_token($body['token'] ?? null);
    $id = trade_image_catalog_id($body['catalog_id'] ?? null);
    $revision = filter_var($body['revision'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
    if (!$revision) json_out(['error' => 'invalid_trade'], 400);

    $pdo->beginTransaction();
    lock_collection($pdo, $uid);
    $listing = live_exchange_listing($pdo, $uid, $token, $revision, $today, true);
    if (!$listing || !in_array($id, array_map('intval', array_column($listing['give'], 'catalog_id')), true)) {
        $pdo->rollBack();
        json_out(['error' => 'trade_changed'], 409);
    }
    $reference = trade_drive_source($pdo, $uid, $id);

    if (!in_array($id, listing_image_catalog_ids($pdo, $token), true)) enforce_trade_image_limit($pdo, $uid, $today);
    $upsert = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql'
        ? 'ON DUPLICATE KEY UPDATE webp = VALUES(webp)'
        : 'ON CONFLICT(listing_token, catalog_id) DO UPDATE SET webp = excluded.webp';
    $stmt = $pdo->prepare("INSERT INTO trade_listing_images (listing_token, owner_id, catalog_id, webp) VALUES (?, ?, ?, ?) $upsert");
    $stmt->execute([$token, $uid, $id, $reference]);
    $pdo->commit();
    json_out(['ok' => true]);
}
