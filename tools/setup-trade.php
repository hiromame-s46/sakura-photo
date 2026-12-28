<?php
/** 既存の DB に募集テーブルを追加する。 */
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require __DIR__ . '/../api/bootstrap.php';
db()->exec(file_get_contents(__DIR__ . '/trade-schema.sql'));
require_once __DIR__ . '/../api/trade-plans.php';
ensure_trade_plans_table(db());
echo "trade schema ok\n";
