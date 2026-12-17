<?php
declare(strict_types=1);
require_once __DIR__.'/api/bootstrap.php';
header('Content-Type: text/html; charset=UTF-8');
header('Cache-Control: private, no-store');
header('X-Robots-Tag: noindex, nofollow, noarchive');
header('Referrer-Policy: no-referrer');
header('X-Content-Type-Options: nosniff');
header("Content-Security-Policy: default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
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
$flash = $_SESSION['photo_message_'.$uid] ?? '';
unset($_SESSION['photo_message_'.$uid]);
if ($_SERVER['REQUEST_METHOD']==='POST') {
    if (!hash_equals($csrf,(string)($_POST['csrf']??'')) || !in_array($_SERVER['HTTP_SEC_FETCH_SITE']??'same-origin',['same-origin','none'],true)) {
        http_response_code(403);
        exit('ページを開き直してください。');
    }
    try {
        if (($_POST['op']??'')==='redeem') {
            photo_redeem($uid,(string)($_POST['code']??''));
            header('Location: ./',true,303);
            exit;
        }
        if (($_POST['op']??'')!=='appeal') throw new DomainException('操作を選んでください。');
        photo_submit_appeal($uid,(string)($_POST['case_id']??''),(string)($_POST['message']??''));
        $_SESSION['photo_message_'.$uid]='異議申し立てを受け付けました。';
    } catch (DomainException $e) {
        $_SESSION['photo_message_'.$uid]=$e->getMessage();
    }
    header('Location: access.php',true,303);
    exit;
}
session_write_close();
function h($value): string { return htmlspecialchars((string)$value,ENT_QUOTES|ENT_SUBSTITUTE,'UTF-8'); }
function stamp($t): string { return date('Y/m/d H:i',(int)$t); }
$ban = photo_active_ban($uid);
$needsCode = photo_needs_code($uid);
$appeals = photo_query('SELECT * FROM photo_appeals WHERE user_id=? ORDER BY submitted_at DESC LIMIT 20',[$uid])->fetchAll();
$current = $ban ? photo_query('SELECT 1 FROM photo_appeals WHERE user_id=? AND case_id=?',[$uid,$ban['case_id']])->fetchColumn() : false;
?>
<!doctype html>
<html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>利用状況 | 櫻フォト</title><link rel="stylesheet" href="assets/admin.css?v=20261214-2">
</head><body class="access">
<header><div class="bar"><strong>櫻フォト</strong><span>ユーザー #<?=$uid?></span></div></header>
<main>
<?php if ($flash): ?><p class="notice" role="status"><?=h($flash)?></p><?php endif ?>
<?php if ($ban): ?>
<h1>櫻フォトの利用停止中です</h1>
<article><strong>停止理由</strong>
<blockquote><?=h($ban['notice']??'以前の停止のため、本人向けの説明はまだ登録されていません。')?></blockquote>
<p>開始　<?=stamp($ban['created_at'])?><br>期間　<?=$ban['expires_at']?stamp($ban['expires_at']).' まで（日本時間）':'永久停止'?></p>
<p>他のBuddiesサービスには影響しません。</p></article>
<?php if (!$current): ?>
<article><h2>異議申し立て</h2><p>停止に間違いがある場合は、管理者に再確認を依頼できます。送信は今回の停止につき1回です。</p>
<form method="post">
<input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="appeal">
<input type="hidden" name="case_id" value="<?=h($ban['case_id'])?>">
<label>確認してほしいこと<textarea required maxlength="1500" rows="6" name="message" placeholder="当時の状況や、間違いだと思う理由（1500文字まで）"></textarea></label>
<button>異議申し立てを送る</button>
</form></article>
<?php endif ?>
<?php elseif ($needsCode): ?>
<h1>招待コードを入力</h1>
<article><p>櫻フォトは現在、招待制です。招待コードはこのアカウントで一度だけ使えます。</p>
<form method="post"><input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="redeem">
<label>招待コード<input name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="48" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"></label>
<button>櫻フォトを始める</button></form></article>
<?php else: ?><h1>櫻フォトを利用できます</h1><a href="./">アプリに戻る</a><?php endif ?>
<?php if ($appeals): ?><h2>異議申し立ての状況</h2><?php endif ?>
<?php foreach ($appeals as $a):
$status=$a['decision'] ?? ($a['expires_at'] && (int)$a['expires_at']<=time() ? 'expired':'pending');
?>
<article><strong><?=h(['pending'=>'確認中','accept'=>'利用停止を解除しました','reject'=>'利用停止を継続します','expired'=>'停止期間が終了しました'][$status])?></strong>
<p><?=stamp($a['submitted_at'])?> 受付</p><details><summary>送った内容</summary><blockquote><?=h($a['message'])?></blockquote></details>
<?php if ($a['reply']): ?><p>管理者からの回答</p><blockquote><?=h($a['reply'])?></blockquote><?php endif ?>
</article><?php endforeach ?>
<div class="bar"><a href="access.php">最新の状態を確認</a><a href="../contact/">お問い合わせ</a><a href="../account/">アカウント管理</a></div>
</main></body></html>
