<?php
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
require __DIR__ . '/drive-lib.php';
require __DIR__ . '/drive-oauth.php';

header('Content-Type: text/html; charset=utf-8');
header('Cache-Control: private, no-store');
header('Referrer-Policy: no-referrer');
header('X-Content-Type-Options: nosniff');
$connected = false;
$state = $_GET['state'] ?? '';
$state = is_string($state) && preg_match('/^[a-f0-9]{64}$/D', $state) ? $state : '';
try {
    $uid = current_user_id();
    if (!$uid || ($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') throw new PhotoDriveError('invalid_drive_state', 400);
    drive_finish_oauth($uid);
    $connected = true;
} catch (PhotoDriveError $error) {
    http_response_code($error->getCode());
}
?>
<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google Driveとの接続 | 櫻フォト</title>
<p><?= $connected ? 'Google Driveに接続しました。' : 'Google Driveに接続できませんでした。' ?></p>
<p>この画面を閉じて櫻フォトに戻れます。</p>
<a href="../settings">櫻フォトの設定に戻る</a>
<script>
  const result = {type: 'sakura-photos-drive', connected: <?= $connected ? 'true' : 'false' ?>, state: <?= json_encode($state) ?>};
  window.opener?.postMessage(result, location.origin);
  if ('BroadcastChannel' in window) {
    const channel = new BroadcastChannel('sakura-photos-drive');
    channel.postMessage(result);
    channel.close();
  }
  if (result.connected) window.close();
</script>
</html>
