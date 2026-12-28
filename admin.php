<?php
declare(strict_types=1);
require_once __DIR__ . '/api/bootstrap.php';
header('Content-Type: text/html; charset=UTF-8');
header('Cache-Control: private, no-store');
header('X-Robots-Tag: noindex, nofollow, noarchive');
header('Referrer-Policy: no-referrer');
header('X-Content-Type-Options: nosniff');
header("Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
date_default_timezone_set('Asia/Tokyo');

// Same administrator as /satellite/admin.php. Never grant access to a default local demo.
$actor = photo_identity();
if (!photo_is_admin($actor)) {
    http_response_code($actor === null ? 401 : 403);
    exit('<!doctype html><html lang="ja"><meta name="viewport" content="width=device-width,initial-scale=1"><title>櫻フォト管理</title><link rel="icon" href="assets/icons/sakura-photo.svg?v=1"><link rel="stylesheet" href="assets/astryx-tokens.css?v=20261228-1">
<link rel="stylesheet" href="assets/admin.css?v=20261228-1"><main><h1>櫻フォト管理</h1><p>管理者のBuddies Accountでログインしてください。</p><a href="../account/?return=%2Fsatellite%2Fphotos%2Fadmin.php">Buddies Accountでログイン</a></main></html>');
}
require_once __DIR__ . '/api/admin-lib.php';
if (account_mode()) {
    session_name('PhotosAdmin');
    session_set_cookie_params(['path'=>'/satellite/photos/', 'secure'=>true, 'httponly'=>true, 'samesite'=>'Strict']);
    if (!session_start(['use_strict_mode'=>true, 'use_only_cookies'=>true])) {
        http_response_code(503);
        exit('管理画面を開けません。');
    }
}
$csrf = $_SESSION['photos_admin_csrf'] ??= bin2hex(random_bytes(32));
$notice = $_SESSION['photos_admin_notice'] ?? '';
$newCode = $_SESSION['photo_new_code'] ?? '';
unset($_SESSION['photos_admin_notice'], $_SESSION['photo_new_code']);
$tabs = ['flow'=>'流通量','reports'=>'通報','users'=>'ユーザー','appeals'=>'異議申し立て','access'=>'公開範囲','history'=>'操作履歴'];
$ops = ['issue'=>'招待コード発行','revoke'=>'招待コード無効化','private'=>'招待制に変更','public'=>'一般公開に変更',
    'accept'=>'異議を認めて解除','reject'=>'異議を審査し停止継続','notice'=>'停止理由を登録','pause'=>'募集を一時停止','suspend'=>'利用を停止','restore'=>'利用停止を解除','resolve'=>'対応済みにする','reopen'=>'未対応に戻す'];
$tab = (string)($_GET['tab'] ?? 'flow');
if (!isset($tabs[$tab])) $tab = 'flow';
$page = max(1, min(100000, (int)($_GET['page'] ?? 1)));
$q = mb_substr(trim((string)($_GET['q'] ?? '')), 0, 100);
function h($value): string { return htmlspecialchars((string)$value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8'); }
function stamp($value): string { return date('Y/m/d H:i', (int)$value); }
/** 一覧に出すアカウント（表示名・ログインID・アカウントID）。先に admin_accounts() で $people を用意しておく */
$people = [];
function who($id, bool $link = true): string {
    global $people;
    $id = (int)$id;
    if (!$id) return '未確定';
    $account = $people[$id] ?? null;
    $name = trim((string)($account['display_name'] ?? ''));
    $text = '<span class="who">'.($name !== '' ? '<strong>'.h($name).'</strong>' : '')
        .($account ? '<span>@'.h($account['username']).'</span>' : '<span>不明なアカウント</span>')
        .'<span>#'.$id.'</span></span>';
    return $link ? '<a class="who-link" href="?tab=users&amp;uid='.$id.'">'.$text.'</a>' : $text;
}
function url_for(array $changes): string {
    return 'admin.php?' . http_build_query($changes + array_intersect_key($_GET, array_flip(['tab','q','sort','page','done','uid'])));
}
function pager(bool $more): void {
    global $page;
    if (!$more && $page === 1) return;
    echo '<div class="bar">';
    if ($page > 1) echo '<a href="'.h(url_for(['page'=>$page-1])).'"><svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12Q12 11.5 4 12M10 6Q4 11 4 12T10 18"/></svg> 前へ</a>';
    echo '<span>'.$page.' ページ</span>';
    if ($more) echo '<a href="'.h(url_for(['page'=>$page+1])).'">次へ <svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12Q12 11.5 20 12M14 6Q20 11 20 12T14 18"/></svg></a>';
    echo '</div>';
}
function action_fields(string $op): void {
    global $csrf, $ops;
    echo '<input type="hidden" name="csrf" value="'.h($csrf).'"><input type="hidden" name="op" value="'.h($op).'">';
    if ($op === 'suspend') {
        echo '<label>停止期間（日本時間）<select name="duration" required><option value="">期間を選択</option>';
        foreach ([1,3,7,14,30,90] as $days) echo '<option value="'.$days.'">'.$days.'日間</option>';
        echo '<option value="permanent">永久停止</option></select></label>';
    }
    if ($op === 'suspend' || $op === 'notice') {
        echo '<label>本人に表示する停止理由<textarea name="notice" required maxlength="500" rows="3" placeholder="通報者の情報は書かないでください"></textarea></label>';
    }
    echo '<label>対応メモ（管理者のみ）<input name="reason" maxlength="500" required placeholder="理由を入力"></label>';
    echo '<button>'.h($ops[$op]).'</button>';
}
photos_admin_setup(db());
if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    if (!hash_equals($csrf, (string)($_POST['csrf'] ?? '')) || !in_array($_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin', ['same-origin','none'], true)) {
        http_response_code(403);
        exit('ページを開き直してください。');
    }
    try {
        admin_apply($actor, $_POST);
        $_SESSION['photos_admin_notice'] = '操作を記録しました。';
    } catch (DomainException $e) {
        $_SESSION['photos_admin_notice'] = $e->getMessage();
    }
    header('Location: '.url_for([]), true, 303);
    exit;
}
session_write_close();
$inbox = admin_reports_sql();
$open = (int)admin_query('SELECT COUNT(*)'.$inbox." WHERE COALESCE(decision.operation,'') <> 'resolve'")->fetchColumn();
$pending = (int)admin_query('SELECT COUNT(*) FROM photo_appeals WHERE decision IS NULL')->fetchColumn();
$offset = ($page - 1) * 20;
?>
<!doctype html>
<html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title><?=h($tabs[$tab])?> | 櫻フォト管理</title>
<link rel="icon" type="image/svg+xml" href="assets/icons/sakura-photo.svg?v=1">
<link rel="stylesheet" href="assets/astryx-tokens.css?v=20261228-1">
<link rel="stylesheet" href="assets/admin.css?v=20261228-1">
</head><body>
<header><div class="bar"><strong>櫻フォト　管理</strong><a href="./">アプリに戻る <svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19Q12 11 18.4 5.5M8 5.3C11 5 16 4.7 18 5Q19 5.2 19 7.3L18.8 16"/></svg></a></div>
<nav><?php foreach ($tabs as $key=>$title): ?>
<a href="?tab=<?=$key?>" <?=$key === $tab ? 'aria-current="page"' : ''?>><?=$title?><?php if ($key === 'reports' && $open): ?> <b><?=$open?></b><?php elseif ($key==='appeals' && $pending): ?> <b><?=$pending?></b><?php endif ?></a>
<?php endforeach ?></nav></header>
<main>
<?php if ($notice): ?><p class="notice" role="status"><?=h($notice)?></p><?php endif ?>
<h1><?=$tabs[$tab]?></h1>
<?php if ($tab === 'flow'):
$labels = ['held'=>'所持枚数','owners'=>'所持人数','give'=>'譲る枚数','want'=>'希望枚数','moved'=>'交換枚数'];
$sort = (string)($_GET['sort'] ?? 'moved');
if (!isset($labels[$sort])) $sort = 'moved';
$flow = admin_flow($q, $sort, $page);
?>
<div class="stats">
<?php foreach (['held'=>'登録枚数','active'=>'募集中','completed'=>'交換件数（30日）','moved'=>'交換枚数（30日）'] as $field=>$label): ?>
<div><?=$label?><strong><?=number_format($flow[$field])?><small><?=in_array($field,['held','moved'])?'枚':'件'?></small></strong></div>
<?php endforeach ?>
</div>
<p>全体の登録枚数はカタログ分のみ。募集にはリンク限定を含みます。交換は直近30日で完了したQR交換と共有した交換予定を集計し、双方が渡した枚数を合計します。</p>
<form class="filters"><input type="hidden" name="tab" value="flow">
<input type="search" name="q" aria-label="写真を検索" placeholder="メンバー・衣装・ポーズ" value="<?=h($q)?>">
<select name="sort" aria-label="並び順"><?php foreach ($labels as $field=>$label): ?><option value="<?=$field?>" <?=$sort===$field?'selected':''?>><?=$label?>の多い順</option><?php endforeach ?></select>
<button>表示</button></form>
<div class="scroll"><table>
<thead><tr><th>写真（<?=$flow['total']?>種）</th><?php foreach ($labels as $label): ?><th><?=$label?></th><?php endforeach ?></tr></thead>
<tbody><?php foreach ($flow['counts'] as $id=>$counts): $card=$flow['details'][$id]??null; ?>
<tr><td><?=h($card ? $card['member_name'].' ・ '.$card['pose'] : '#'.$id)?><small><?=h($card['kind_name']??'')?></small>
<?php if ($counts['give'] || $counts['want']): ?><a href="<?=h(url_for(['card'=>$id]))?>#offers">募集を見る</a><?php endif ?></td>
<?php foreach ($labels as $field=>$label): ?><td><?=number_format($counts[$field])?></td><?php endforeach ?></tr>
<?php endforeach ?></tbody></table></div>
<?php if (!$flow['counts']): ?><p>該当する写真はありません。</p><?php endif; pager($flow['total'] > $page*30); ?>

<?php $selected=(int)($_GET['card']??0);
if (isset($flow['counts'][$selected])):
    $photo=$flow['details'][$selected]??[];
?>
<h2 id="offers">募集中　<?=h($photo ? $photo['member_name'].' ・ '.$photo['kind_name'].' ・ '.$photo['pose'] : '#'.$selected)?></h2>
<?php $offers=admin_query('SELECT user_id,token,payload FROM trade_listings WHERE live_date IS NULL OR live_date >= ? ORDER BY updated_at DESC',[date('Y-m-d')])->fetchAll();
$people=admin_accounts(array_column($offers,'user_id'));
foreach ($offers as $listing):
    $data=json_decode($listing['payload'],true);
    if (!empty($data['paused'])) continue;
    foreach (['give'=>'譲','want'=>'求'] as $side=>$label):
        $quantity=array_column($data[$side]??[], 'quantity','catalog_id')[$selected]??0;
        if (!$quantity) continue;
?>
<article class="bar"><strong><?=$label?>　<?=(int)$quantity?>枚　<?=h($data['alias']??'')?></strong>
<a href="trade?listing=<?=rawurlencode($listing['token'])?>" target="_blank" rel="noopener">募集を確認 <svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19Q12 11 18.4 5.5M8 5.3C11 5 16 4.7 18 5Q19 5.2 19 7.3L18.8 16"/></svg></a>
<?=who($listing['user_id'])?></article>
<?php endforeach; endforeach; endif ?>
<?php elseif ($tab === 'reports'):
$done = !empty($_GET['done']);
$rows = admin_query('SELECT r.*, decision.reason AS memo'.$inbox." WHERE COALESCE(decision.operation,'') ".($done?'=':'<>')." 'resolve' ORDER BY r.created_at DESC, r.report_key LIMIT 21 OFFSET $offset")->fetchAll();
$people = admin_accounts([...array_column($rows,'reporter_id'), ...array_column($rows,'reported_id')]);
?>
<div class="bar"><a href="?tab=reports" <?=$done?'':'aria-current="page"'?>>未対応（<?=$open?>）</a><a href="?tab=reports&amp;done=1" <?=$done?'aria-current="page"':''?>>対応済み</a></div>
<?php if (!$rows): ?><p>通報はありません。</p><?php endif ?>
<?php foreach (array_slice($rows,0,20) as $r): ?>
<article><div class="bar"><strong><?=h(['comment'=>'公開コメント','thread'=>'旧チャット','exchange'=>'QR交換','listing'=>'募集'][$r['kind']]??'通報')?></strong><time><?=stamp($r['created_at'])?></time></div>
<p class="people">通報者 <?=who($r['reporter_id'])?> <svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12Q12 11.5 20 12M14 6Q20 11 20 12T14 18"/></svg> 対象 <?=who($r['reported_id'])?></p>
<p>通知メール<?= $r['mail_sent']?'送信済み':'未送信'?></p>
<blockquote><?=h($r['reason'])?></blockquote>
<small>対象ID　<?=h($r['target'])?></small>
<?php if ($r['kind']==='listing'): ?><a href="trade?listing=<?=rawurlencode($r['target'])?>" target="_blank" rel="noopener">募集を確認 <svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19Q12 11 18.4 5.5M8 5.3C11 5 16 4.7 18 5Q19 5.2 19 7.3L18.8 16"/></svg></a><?php endif ?>
<?php if ($excerpt=json_decode((string)$r['excerpt'],true)): ?>
<details><summary><?= $r['kind']==='comment'?'通報時の公開コメント':'通報者が添付した会話（内容は未検証）' ?></summary>
<?php foreach ($excerpt as $line): ?><p><?=$line['mine']?'通報者':'相手'?>　<?=h($line['text'])?></p><?php endforeach ?></details><?php endif ?>
<?php if ($r['memo']): ?><p>対応メモ　<?=h($r['memo'])?></p><?php endif ?>
<form method="post" class="filters">
<input type="hidden" name="report" value="<?=h($r['report_key'])?>">
<?php if (!$done && $r['kind']==='comment'): ?>
<label><input type="checkbox" name="remove_comment" value="yes"> 対応済みにするとき、この公開コメントを削除する（元に戻せません）</label>
<?php endif ?>
<?php action_fields($done?'reopen':'resolve'); ?>
</form>
</article>
<?php endforeach; pager(count($rows)>20); ?>
<?php elseif ($tab === 'access'):
$private=photo_invite_only();
?>
<article><h2>現在の公開範囲　<?=$private?'招待制':'一般公開'?></h2>
<p>招待制にすると、管理者以外は既存ユーザーもコードが必要です。未ログインの人は募集一覧や共有リンクを見られません。すでにコードを使った人は再入力不要です。</p>
<details><summary><?=$private?'一般公開に戻す':'招待制に切り替える'?></summary>
<form method="post">
<input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="<?=$private?'public':'private'?>">
<label><input type="checkbox" name="confirm" value="yes" required> 変更の影響を確認しました</label>
<button>公開範囲を変更</button></form></details></article>
<article><h2>招待コード</h2>
<p>発行から7日間、1人だけ使えます。コードの全文は発行直後だけ表示します。一般公開中も発行できますが、入力は招待制のときだけです。</p>
<?php if ($newCode): ?><div class="notice">今すぐコピーしてください。<code><?=h($newCode)?></code></div><?php endif ?>
<form method="post"><input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="issue"><button>コードを発行</button></form>
</article>
<?php $rows=admin_query("SELECT * FROM photo_invitations ORDER BY created_at DESC,code_hash LIMIT 21 OFFSET $offset")->fetchAll();
foreach(array_slice($rows,0,20) as $row):
$available=!$row['used_by'] && !$row['revoked_at'] && (int)$row['expires_at']>time();
?>
<article><div class="bar"><strong>末尾 <?=h($row['suffix'])?></strong>
<span><?=$row['used_by']?'使用済み #'.(int)$row['used_by']:($row['revoked_at']?'無効':($available?'未使用':'期限切れ'))?></span></div>
<small>発行 <?=stamp($row['created_at'])?>　期限 <?=stamp($row['expires_at'])?></small>
<?php if ($available): ?><form method="post"><input type="hidden" name="csrf" value="<?=h($csrf)?>"><input type="hidden" name="op" value="revoke"><input type="hidden" name="hash" value="<?=h($row['code_hash'])?>">
<label><input type="checkbox" name="confirm" value="yes" required> このコードを無効にする</label><button>無効にする</button></form><?php endif ?></article>
<?php endforeach; pager(count($rows)>20); ?>
<?php elseif ($tab === 'appeals'):
$done=!empty($_GET['done']);
$rows=admin_query('SELECT * FROM photo_appeals WHERE decision IS '.($done?'NOT ':'')."NULL ORDER BY submitted_at DESC,case_id LIMIT 21 OFFSET $offset")->fetchAll();
$people=admin_accounts(array_column($rows,'user_id'));
?>
<div class="bar"><a href="?tab=appeals" <?=$done?'':'aria-current="page"'?>>未審査（<?=$pending?>）</a><a href="?tab=appeals&amp;done=1" <?=$done?'aria-current="page"':''?>>審査済み・期間終了</a></div>
<?php if (!$rows): ?><p>異議申し立てはありません。</p><?php endif ?>
<?php foreach(array_slice($rows,0,20) as $a): ?>
<article><div class="bar"><?=who($a['user_id'])?><time><?=stamp($a['submitted_at'])?> 受付</time></div>
<p>停止期間　<?=$a['expires_at']?stamp($a['expires_at']).' まで':'永久停止'?></p>
<p>本人への停止理由</p><blockquote><?=h($a['notice']?:'未登録')?></blockquote>
<p>異議申し立て</p><blockquote><?=h($a['message'])?></blockquote>
<?php if ($done): ?>
<strong><?=h(['accept'=>'停止を解除','reject'=>'停止を継続','expired'=>'期間終了'][$a['decision']])?>　<?=stamp($a['reviewed_at'])?></strong>
<?php if ($a['reply']): ?><blockquote><?=h($a['reply'])?></blockquote><?php endif ?>
<?php else: ?>
<form method="post">
<input type="hidden" name="case_id" value="<?=h($a['case_id'])?>">
<input type="hidden" name="csrf" value="<?=h($csrf)?>">
<label>判断<select name="op" required><option value="">選んでください</option><option value="accept">申し立てを認め、停止を解除</option><option value="reject">停止を継続</option></select></label>
<label>本人への回答<textarea name="reply" rows="3" maxlength="500" required></textarea></label>
<label>対応メモ（管理者のみ）<input name="reason" maxlength="500" required></label>
<label><input type="checkbox" name="confirm" value="yes" required> 判断と回答を確認しました</label>
<button>審査を確定</button></form>
<?php endif ?></article>
<?php endforeach; pager(count($rows)>20); ?>
<?php elseif ($tab === 'users'):
$id = max(0,(int)($_GET['uid']??0));
$account = $id || $q!=='' ? admin_account($id,$q) : null;
?>
<form class="filters"><input type="hidden" name="tab" value="users">
<input type="number" min="1" name="uid" aria-label="アカウントID" placeholder="アカウントID" value="<?=$id?:''?>">
<input name="q" aria-label="ログインID" placeholder="またはログインID（完全一致）" value="<?=h($q)?>"><button>検索</button></form>
<?php if ($account):
$uid=(int)$account['id'];
$ban=photo_active_ban($uid);
$listing=admin_query('SELECT * FROM trade_listings WHERE user_id=?',[$uid])->fetch();
$payload=json_decode($listing['payload']??'{}',true);
$version=(int)admin_query('SELECT MAX(id) FROM photo_admin_log WHERE user_id=? AND report_key IS NULL',[$uid])->fetchColumn();
?>
<article><h2><?=h(trim((string)($account['display_name']??''))!==''?$account['display_name']:$account['username'])?></h2>
<dl class="ids">
<div><dt>表示名</dt><dd><?=h(trim((string)($account['display_name']??''))!==''?$account['display_name']:'未設定')?></dd></div>
<div><dt>ログインID</dt><dd><code class="inline">@<?=h($account['username'])?></code></dd></div>
<div><dt>アカウントID</dt><dd><code class="inline">#<?=$uid?></code></dd></div>
</dl>
<p><?=$ban?'停止中　'.($ban['expires_at']?stamp($ban['expires_at']).' まで':'永久停止'):'利用制限なし'?></p>
<?php if ($ban): ?><p>本人への理由　<?=h($ban['notice']??'未登録')?></p><p>非公開メモ　<?=h($ban['reason'])?></p><?php endif ?>
<p><?=photo_needs_code($uid)?'招待コード未入力':''?></p>
<?php if ($listing): ?><p>募集名　<?=h($payload['alias']??'')?>　<?=!empty($payload['paused'])?'一時停止中':''?>　<a href="trade?listing=<?=rawurlencode($listing['token'])?>" target="_blank" rel="noopener">募集を確認 <svg class="photo-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19Q12 11 18.4 5.5M8 5.3C11 5 16 4.7 18 5Q19 5.2 19 7.3L18.8 16"/></svg></a></p><?php endif ?>
<?php if ($uid!==1):
$actions=$ban?['restore']:['suspend'];
if ($ban && $ban['notice']===null) $actions[]='notice';
if (!$ban && $listing && empty($payload['paused'])) array_unshift($actions,'pause');
foreach ($actions as $op): ?>
<details><summary><?=h($ops[$op])?></summary>
<p><?=h(['notice'=>'以前の非公開メモは表示せず、本人に伝える理由だけを登録します。','pause'=>'本人が再開できます。ログインは止めません。','suspend'=>'櫻フォトのみ利用停止。募集を止め、未完了のQR交換を無効にします。所持データは残ります。','restore'=>'櫻フォトを再び利用できます。募集は自動では再開しません。'][$op])?></p>
<form method="post">
<input type="hidden" name="uid" value="<?=$uid?>"><input type="hidden" name="version" value="<?=$version?>">
<input type="hidden" name="token" value="<?=h($listing['token']??'')?>"><input type="hidden" name="revision" value="<?=(int)($listing['revision']??0)?>">
<label><input type="checkbox" name="confirm" value="yes" required> #<?=$uid?> @<?=h($account['username'])?><?=trim((string)($account['display_name']??''))!==''?'（'.h($account['display_name']).'）':''?> への操作を確認しました</label>
<?php action_fields($op); ?></form></details>
<?php endforeach; endif ?></article>
<?php elseif ($id || $q!==''): ?><p>該当するアカウントがありません。</p><?php endif ?>
<h2>利用停止中</h2>
<?php $rows=admin_query("SELECT * FROM photo_suspensions WHERE expires_at IS NULL OR expires_at>? ORDER BY created_at DESC,user_id LIMIT 21 OFFSET $offset",[time()])->fetchAll();
$people=admin_accounts(array_column($rows,'user_id'));
if (!$rows): ?><p>利用停止中のユーザーはいません。</p><?php endif ?>
<?php foreach (array_slice($rows,0,20) as $row): ?>
<article><div class="bar"><?=who($row['user_id'])?><span><?=$row['expires_at']?stamp($row['expires_at']).' まで':'永久停止'?></span></div><p><?=h($row['reason'])?></p></article>
<?php endforeach; pager(count($rows)>20); ?>
<?php else:
$rows=admin_query("SELECT * FROM photo_admin_log ORDER BY id DESC LIMIT 21 OFFSET $offset")->fetchAll();
$people=admin_accounts([...array_column($rows,'actor_id'), ...array_column($rows,'user_id')]);
if (!$rows): ?><p>操作履歴はありません。</p><?php endif ?>
<?php foreach (array_slice($rows,0,20) as $row): ?>
<article><div class="bar"><strong><?=h($ops[$row['operation']]??'')?></strong><time><?=stamp($row['created_at'])?></time></div>
<p class="people">管理者 <?=who($row['actor_id'],false)?>　対象 <?=who($row['user_id'])?>　<?=h($row['report_key'])?></p>
<blockquote><?=h($row['reason'])?></blockquote></article>
<?php endforeach; pager(count($rows)>20); endif ?>
</main></body></html>
