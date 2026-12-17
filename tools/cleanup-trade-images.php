<?php
/** Run periodically to purge image references of expired share links. */
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require __DIR__ . '/../api/bootstrap.php';

$pdo = db();
$today = (new DateTimeImmutable('now', new DateTimeZone('Asia/Tokyo')))->format('Y-m-d');
$expired = [
    ['trade_exchange_images', 'exchange_token IN (SELECT ex.token FROM trade_exchanges ex
        WHERE ex.completed_at IS NULL AND (ex.expires_at < ? OR NOT EXISTS (
            SELECT 1 FROM trade_listings l WHERE l.token = ex.listing_token AND l.revision = ex.listing_revision
              AND (l.live_date IS NULL OR l.live_date >= ?))))', [time(), $today]],
    ['trade_listing_images', 'listing_token NOT IN (SELECT token FROM trade_listings WHERE live_date IS NULL OR live_date >= ?)', [$today]],
];
$pdo->beginTransaction();
foreach ($expired as [$table, $condition, $values]) {
    $pdo->prepare("DELETE FROM $table WHERE $condition")->execute($values);
}
$pdo->commit();
