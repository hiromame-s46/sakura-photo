<?php
/**
 * 初期セットアップ（CLI 専用）
 *   php tools/setup.php /path/to/sakurazaka_photo_catalog.json
 * - スキーマ作成（SQLite / MySQL は .env の設定に従う）
 * - フォトレ抽出カタログ JSON の投入（members / kinds / catalog）
 * - デモユーザーの作成（demo / demo1234）※ログインスタブ用、本番では差し替え
 */
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { fwrite(STDERR, "CLI only\n"); exit(1); }

require __DIR__ . '/../api/bootstrap.php';

$catalogJson = $argv[1] ?? '';
if ($catalogJson === '' || !is_file($catalogJson)) {
    fwrite(STDERR, "usage: php tools/setup.php <sakurazaka_photo_catalog.json>\n");
    exit(1);
}

$pdo = db();
$driver = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
$schemaFile = app_root() . "/tools/schema.{$driver}.sql";
$sql = file_get_contents($schemaFile);
foreach (array_filter(array_map('trim', explode(';', $sql))) as $stmt) {
    if ($stmt !== '') $pdo->exec($stmt);
}
$pdo->exec(file_get_contents(__DIR__ . '/trade-schema.sql'));
$pdo->exec(file_get_contents(__DIR__ . '/holdings-schema.sql'));
$pdo->exec(file_get_contents(__DIR__ . '/wishlist-schema.sql'));
echo "schema ok ({$driver})\n";

$rows = json_decode(file_get_contents($catalogJson), true);
if (!is_array($rows)) { fwrite(STDERR, "invalid catalog json\n"); exit(1); }

$pdo->beginTransaction();
$insert = $driver === 'mysql' ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
$insM = $pdo->prepare("$insert INTO members (id, name, generation) VALUES (:id, :name, :gen)");
$insK = $pdo->prepare("$insert INTO kinds (id, name) VALUES (:id, :name)");
$insC = $pdo->prepare("$insert INTO catalog (id, member_id, kind_id, pose) VALUES (:id, :mid, :kid, :pose)");
foreach ($rows as $r) {
    $insM->execute([':id' => $r['member_id'], ':name' => $r['member_name'], ':gen' => $r['generation']]);
    $insK->execute([':id' => $r['kind_id'], ':name' => $r['kind_name']]);
    $insC->execute([':id' => $r['catalog_id'], ':mid' => $r['member_id'], ':kid' => $r['kind_id'], ':pose' => $r['pose_name']]);
}
$pdo->commit();

foreach (['members', 'kinds', 'catalog'] as $t) {
    $n = $pdo->query("SELECT COUNT(*) FROM {$t}")->fetchColumn();
    echo "{$t}: {$n}\n";
}

// デモユーザー（ログインスタブ用）
$exists = $pdo->query("SELECT COUNT(*) FROM users WHERE username = 'demo'")->fetchColumn();
if (!$exists) {
    $stmt = $pdo->prepare('INSERT INTO users (username, password_hash) VALUES (:u, :h)');
    $stmt->execute([':u' => 'demo', ':h' => password_hash('demo1234', PASSWORD_DEFAULT)]);
    echo "demo user created (demo / demo1234)\n";
}
echo "done\n";
