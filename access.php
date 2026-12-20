<?php
declare(strict_types=1);
require_once __DIR__.'/api/bootstrap.php';
header('Content-Type: text/html; charset=UTF-8');
header('Cache-Control: private, no-store');
header('X-Robots-Tag: noindex, nofollow, noarchive');
header('Referrer-Policy: no-referrer');
header('X-Content-Type-Options: nosniff');
header("Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
date_default_timezone_set('Asia/Tokyo');
$uid = photo_identity();
if (!$uid) {
    header('Location: ./?login=1',true,303);
    exit;
}
if (account_mode()) {
    session_name('PhotosAccess');
    session_set_cookie_params(['path'=>'/satellite/photos/', 'secure'=>true, 'httponly'=>true, 'samesite'=>'Strict']);
    if (!session_start(['use_strict_mode'=>true, 'use_only_cookies'=>true])) {
        http_response_code(503);
        exit('ページを開き直してください。');
    }
}
photo_invite_only();
$csrf = $_SESSION['photo_access_'.$uid] ??= bin2hex(random_bytes(32));
$flash = $_SESSION['photo_message_'.$uid] ?? null;
unset($_SESSION['photo_message_'.$uid]);
if (is_string($flash)) $flash = ['text'=>$flash, 'type'=>'info'];
if ($_SERVER['REQUEST_METHOD']==='POST') {
    if (!hash_equals($csrf,(string)($_POST['csrf']??'')) || !in_array($_SERVER['HTTP_SEC_FETCH_SITE']??'same-origin',['same-origin','none'],true)) {
        http_response_code(403);
        exit('ページを開き直してください。');
    }
    $op = (string)($_POST['op'] ?? '');
    try {
        if ($op === 'export') {
            // 利用が制限されていても、自分の所持情報は手元に持ち出せるようにする
            require_once __DIR__.'/api/personal-holdings.php';
            require_once __DIR__.'/api/holdings-csv.php';
            session_write_close();
            $csv = collection_csv(collection_list(db(), $uid));
            $stamp = date('ymd_Hi');
            header('Content-Type: text/csv; charset=UTF-8');
            header('Content-Disposition: attachment; filename="holdings_'.$stamp.'.csv"; filename*=UTF-8\'\''.rawurlencode('所持枚数_'.$stamp.'.csv'));
            header('Content-Length: '.strlen($csv));
            echo $csv;
            exit;
        }
        if ($op === 'redeem') {
            photo_redeem($uid,(string)($_POST['code']??''));
            header('Location: ./',true,303);
            exit;
        }
        if ($op !== 'appeal') throw new DomainException('操作を選んでください。');
        photo_submit_appeal($uid,(string)($_POST['case_id']??''),(string)($_POST['message']??''));
        $_SESSION['photo_message_'.$uid] = ['text'=>'異議申し立てを受け付けました。管理者が確認して、このページでお知らせします。', 'type'=>'success'];
    } catch (DomainException $e) {
        $_SESSION['photo_message_'.$uid] = ['text'=>$e->getMessage(), 'type'=>'error'];
    } catch (Throwable $e) {
        if ($op !== 'export') throw $e;
        error_log('photos access export: '.$e->getMessage());
        $_SESSION['photo_message_'.$uid] = ['text'=>'所持情報を書き出せませんでした。時間をおいて、もう一度お試しください。', 'type'=>'error'];
    }
    header('Location: access.php',true,303);
    exit;
}
session_write_close();
function h($value): string { return htmlspecialchars((string)$value,ENT_QUOTES|ENT_SUBSTITUTE,'UTF-8'); }
function stamp($t): string { return date('Y/m/d H:i',(int)$t); }
/** 集計の1項目。表がまだ無い環境などで失敗しても、ページ全体は表示する */
function usage_value(string $sql, array $params): ?array {
    try { return photo_query($sql,$params)->fetch() ?: null; }
    catch (Throwable $e) { return null; }
}
$ban = photo_active_ban($uid);
$needsCode = !$ban && photo_needs_code($uid);
$appeals = photo_query('SELECT * FROM photo_appeals WHERE user_id=? ORDER BY submitted_at DESC LIMIT 20',[$uid])->fetchAll();
$current = $ban ? photo_query('SELECT 1 FROM photo_appeals WHERE user_id=? AND case_id=?',[$uid,$ban['case_id']])->fetchColumn() : false;

// あなたのデータ（読み取りのみ。カタログや Drive への通信はしない）
try { ensure_holding_dates(db()); } catch (Throwable $e) { /* 取得日が無くても他の集計は出す */ }
$year = date('Y').'-01-01';
$catalogRows = usage_value('SELECT COUNT(*) AS kinds, COALESCE(SUM(quantity),0) AS total,
    COALESCE(SUM(CASE WHEN acquired_on >= ? THEN 1 ELSE 0 END),0) AS this_year
    FROM holdings WHERE user_id=? AND quantity>0',[$year,$uid])
    ?? usage_value('SELECT COUNT(*) AS kinds, COALESCE(SUM(quantity),0) AS total, NULL AS this_year
    FROM holdings WHERE user_id=? AND quantity>0',[$uid]);
$personalRows = usage_value('SELECT COUNT(*) AS kinds, COALESCE(SUM(quantity),0) AS total,
    COALESCE(SUM(CASE WHEN acquired_on >= ? THEN 1 ELSE 0 END),0) AS this_year
    FROM personal_holdings WHERE user_id=? AND quantity>0',[$year,$uid]);
$owned = [
    'kinds' => (int)($catalogRows['kinds'] ?? 0) + (int)($personalRows['kinds'] ?? 0),
    'total' => (int)($catalogRows['total'] ?? 0) + (int)($personalRows['total'] ?? 0),
    'this_year' => isset($catalogRows['this_year']) ? (int)$catalogRows['this_year'] + (int)($personalRows['this_year'] ?? 0) : null,
];
$wishes = usage_value('SELECT COUNT(*) AS n FROM wishlist WHERE user_id=?',[$uid]);
$listing = usage_value('SELECT payload, live_date FROM trade_listings WHERE user_id=?',[$uid]);
$listingState = '未作成';
if ($listing) {
    $payload = json_decode((string)$listing['payload'], true) ?: [];
    if (!empty($payload['paused'])) $listingState = '一時停止中';
    elseif ($listing['live_date'] && $listing['live_date'] < date('Y-m-d')) $listingState = '公演日が過ぎました';
    else $listingState = '公開中';
}
$trades = usage_value('SELECT COUNT(*) AS n FROM trade_exchanges WHERE completed_at IS NOT NULL AND (owner_id=? OR partner_id=?)',[$uid,$uid]);
$driveConnected = is_file(app_root().'/.data/drive/'.$uid.'.enc');
$driveState = json_decode((string)@file_get_contents(app_root().'/.data/drive/'.$uid.'.backup.json'), true);
$driveBackup = (int)($driveState['at'] ?? 0);

$status = $ban ? 'restricted' : ($needsCode ? 'invite' : 'ok');
$icons = [
    'restricted' => '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><path d="M12 14.5v2.5"/></svg>',
    'invite' => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h17v4a2 2 0 0 0 0 4v4h-17v-4a2 2 0 0 0 0-4z"/><path d="M9.5 7.5v12" stroke-dasharray="2 2.5"/></svg>',
    'ok' => '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.8 2.8L16.5 9.5"/></svg>',
];
$appealLabels = ['pending'=>'確認中','accept'=>'利用制限を解除しました','reject'=>'利用制限を継続します','expired'=>'制限期間が終了しました'];
?>
<!doctype html>
<html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>利用状況 | 櫻フォト</title>
<link rel="icon" href="assets/brand/sakuraphoto-icon-90.png">
<link rel="stylesheet" href="assets/access.css?v=20261218-1">
</head><body>
<header class="top">
  <span class="brand"><img src="assets/brand/sakuraphoto-icon-90.png" alt="" width="28" height="28">櫻フォト</span>
  <?php if ($status === 'ok'): ?><a class="top-link" href="./">アプリに戻る</a><?php endif ?>
</header>
<main>
<?php if ($flash): ?><p class="flash <?=h($flash['type'] ?? 'info')?>" role="<?=($flash['type'] ?? '')==='error'?'alert':'status'?>"><?=h($flash['text'] ?? '')?></p><?php endif ?>

<section class="hero <?=$status?>">
  <span class="hero-icon"><?=$icons[$status]?></span>
  <?php if ($status === 'restricted'): ?>
  <h1>櫻フォトの利用が制限されています</h1>
  <p>管理者の判断により、このアカウントでの櫻フォトの利用を一時的に止めています。所持情報は消えていません。ほかの Buddies のサービスは、これまでどおり使えます。</p>
  <?php elseif ($status === 'invite'): ?>
  <h1>招待コードを入力してください</h1>
  <p>櫻フォトは現在、招待制です。届いた招待コードを入力すると、すぐに使い始められます。</p>
  <?php else: ?>
  <h1>櫻フォトを利用できます</h1>
  <p>このアカウントに利用の制限はありません。</p>
  <?php endif ?>
</section>

<?php if ($ban):
$remaining = $ban['expires_at'] ? max(1, (int)ceil(((int)$ban['expires_at'] - time()) / 86400)) : null;
?>
<section class="card">
  <h2>制限の内容</h2>
  <dl class="facts">
    <div><dt>理由</dt><dd class="reason"><?=h($ban['notice'] ?? '説明を準備しています。しばらくしてから、このページをもう一度ご確認ください。')?></dd></div>
    <div><dt>開始</dt><dd><?=stamp($ban['created_at'])?></dd></div>
    <div><dt>解除予定</dt><dd><?=$ban['expires_at'] ? stamp($ban['expires_at']).' まで<span class="sub">あと'.$remaining.'日（日時は日本時間）</span>' : '期限なし<span class="sub">異議申し立てで再確認を依頼できます</span>'?></dd></div>
  </dl>
  <p class="note">制限中は募集が一時停止され、途中だった QR 交換は取り消されています。制限が解けても募集は自動では再開しないので、必要ならご自身で再開してください。</p>
</section>
<?php endif ?>

<?php if ($needsCode): ?>
<section class="card">
  <h2>招待コード</h2>
  <form method="post" class="stack"><input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="redeem">
    <label>コード<input name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="48" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"></label>
    <p class="hint">コードは1回だけ使えます。ハイフンは省略してもかまいません。</p>
    <button class="primary">櫻フォトを始める</button>
  </form>
</section>
<?php endif ?>

<section class="card">
  <h2>あなたのデータ</h2>
  <div class="stats">
    <div><span>所持</span><strong><?=number_format($owned['total'])?><small>枚</small></strong><em><?=number_format($owned['kinds'])?> 種類</em></div>
    <div><span>今年手に入れた</span><strong><?=$owned['this_year'] === null ? '—' : number_format($owned['this_year'])?><small><?=$owned['this_year'] === null ? '' : '種類'?></small></strong><em><?=date('Y')?>年</em></div>
    <div><span>欲しい写真</span><strong><?=$wishes === null ? '—' : number_format((int)$wishes['n'])?><small><?=$wishes === null ? '' : '件'?></small></strong></div>
    <div><span>完了した交換</span><strong><?=$trades === null ? '—' : number_format((int)$trades['n'])?><small><?=$trades === null ? '' : '回'?></small></strong></div>
  </div>
  <ul class="rows">
    <li><span>募集</span><b><?=h($listingState)?></b></li>
    <li><span>Google Drive</span><b><?=$driveConnected ? '接続済み' : '未接続'?></b></li>
    <?php if ($driveConnected): ?><li><span>所持枚数の自動バックアップ</span><b><?=$driveBackup ? stamp($driveBackup) : 'まだありません'?></b></li><?php endif ?>
  </ul>
  <form method="post" class="export">
    <input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="export">
    <button class="<?=$ban ? 'primary' : 'secondary'?>"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5M4.5 15.5v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3"/></svg>所持情報を書き出す（CSV）</button>
    <p class="hint">メンバー・衣装・ポーズ・枚数・取得日を、アプリの「CSVから復元」でそのまま読み込める形式で保存します。画像やメッセージは含みません。</p>
  </form>
</section>

<?php if ($ban && !$current): ?>
<section class="card">
  <h2>異議申し立て</h2>
  <p>制限に心当たりがない場合や、事情を伝えたい場合は、管理者に再確認を依頼できます。送れるのは今回の制限につき1回です。</p>
  <form method="post" class="stack">
    <input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="appeal">
    <input type="hidden" name="case_id" value="<?=h($ban['case_id'])?>">
    <label>確認してほしいこと<textarea required maxlength="1500" rows="6" name="message" placeholder="当時の状況や、間違いだと思う理由（1500文字まで）"></textarea></label>
    <button class="primary">異議申し立てを送る</button>
  </form>
</section>
<?php endif ?>

<?php if ($appeals): ?>
<section class="card">
  <h2>異議申し立ての状況</h2>
  <ol class="appeals">
  <?php foreach ($appeals as $a):
  $state = $a['decision'] ?? ($a['expires_at'] && (int)$a['expires_at']<=time() ? 'expired':'pending'); ?>
    <li>
      <div class="appeal-head"><span class="chip <?=h($state)?>"><?=h($appealLabels[$state] ?? '')?></span><time><?=stamp($a['submitted_at'])?> 受付</time></div>
      <?php if ($a['reply']): ?><p class="label">管理者からの回答</p><blockquote><?=h($a['reply'])?></blockquote><?php endif ?>
      <details><summary>送った内容</summary><blockquote><?=h($a['message'])?></blockquote></details>
    </li>
  <?php endforeach ?>
  </ol>
</section>
<?php endif ?>

<nav class="links" aria-label="関連するページ">
  <a href="access.php">最新の状態に更新</a>
  <a href="../contact/">お問い合わせ</a>
  <a href="../account/">Buddies Account</a>
</nav>
</main></body></html>
