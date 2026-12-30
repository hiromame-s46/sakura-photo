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
// 旧MySQL環境では、写真の種類が多い募集がTEXTの64KBに収まらない。
$pdo = db();
if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') {
    foreach (['trade_listings' => ['payload'], 'trade_exchanges' => ['payload'], 'trade_plans' => ['give', 'want']] as $table => $fields) {
        $changes = [];
        foreach ($pdo->query("SHOW COLUMNS FROM $table") as $column) {
            if (in_array($column['Field'], $fields, true) && $column['Type'] === 'text') {
                $changes[] = 'MODIFY COLUMN ' . $column['Field'] . ' MEDIUMTEXT NOT NULL';
            }
        }
        if ($changes) $pdo->exec("ALTER TABLE $table " . implode(', ', $changes));
    }
}
echo "trade schema ok\n";
