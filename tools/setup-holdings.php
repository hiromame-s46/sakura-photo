<?php
declare(strict_types=1);
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require __DIR__ . '/../api/bootstrap.php';
db()->exec(file_get_contents(__DIR__ . '/holdings-schema.sql'));
db()->exec(file_get_contents(__DIR__ . '/wishlist-schema.sql'));
echo "holdings schema ok\n";
