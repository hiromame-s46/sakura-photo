<?php
/**
* OCR テキスト → カタログ候補の照合
* POST /api/match.php {text: "OCRで読んだ文字列"}
* → {groups: [{member_id, member_name, kind_id, kind_name, score,
* member_score, kind_score,
* poses: [{catalog_id, pose}]}], auto: bool,
* top_members: [...], top_kinds: [...]}
*
* 考え方（ocr-research.md より）:
* 生写真の下帯には「メンバー名」と「種別名」が印刷されている。
* OCR テキストを正規化し、カタログのメンバー名・種別名とあいまい照合する。
* - 部分一致なら満点
* - そうでなければ「名前と同じ長さ前後の部分文字列」との最大 Dice 係数
* （OCR の 1 文字誤読や、テキストへの他語混入に強くするため）
* - メンバーが特定できたら、その文字列を除いた残りで種別を評価する
* 候補は member×kind の組合せ単位で返し、ポーズは poses に含める。
*/
declare(strict_types=1);
require __DIR__. '/bootstrap.php';
require_user_id();

$b = json_body();
$text = (string)($b['text']?? '');
if (trim($text) === '') json_out(['groups' => [], 'auto' => false]);

function normalize_text(string $s): string {
if (class_exists('Normalizer')) {
$s = Normalizer::normalize($s, Normalizer::FORM_KC)?: $s;
}
$s = mb_convert_kana($s, 'asKV', 'UTF-8');
$s = strtr($s, [
'﨑' => '崎', '髙' => '高', '澤' => '沢', '齋' => '斉', '齊' => '斉',
'邊' => '辺', '邉' => '辺', '嶋' => '島', '廣' => '広', '濱' => '浜',
'櫻' => '桜', '瀧' => '滝', '遥' => '遙',
]);
$s = preg_replace('/[\s　「」『』（）()\[\]・,。、!！?？:：;；\/\\|｜\-—_~〜\'"“”‘’.]/u', '', $s);
$s = mb_strtolower($s, 'UTF-8');
return str_replace('sample', '', $s); // 透かし等のノイズ語
}

/** 種別名の正規化: 末尾の（櫻坂46）等の定型サフィックスを落とす */
function normalize_kind(string $s): string {
return str_replace('桜坂46', '', normalize_text($s));
}

function bigrams(string $s): array {
$len = mb_strlen($s, 'UTF-8');
if ($len < 2) return [$s];
$out = [];
for ($i = 0; $i < $len - 1; $i++) $out[] = mb_substr($s, $i, 2, 'UTF-8');
return $out;
}

function dice(string $a, string $b): float {
if ($a === '' || $b === '') return 0.0;
if ($a === $b) return 1.0;
$ba = bigrams($a); $bb = bigrams($b);
$countB = [];
foreach ($bb as $g) $countB[$g] = ($countB[$g]?? 0) + 1;
$hit = 0;
foreach ($ba as $g) {
if (!empty($countB[$g])) { $hit++; $countB[$g]--;}
}
return (2.0 * $hit) / (count($ba) + count($bb));
}

function name_score(string $normalizedText, string $normalizedName): float {
if ($normalizedName === '') return 0.0;
if (mb_strpos($normalizedText, $normalizedName)!== false) return 1.0;
if (mb_strpos($normalizedName, $normalizedText)!== false && mb_strlen($normalizedText) >= 3) return 0.9;
$best = dice($normalizedText, $normalizedName);
$nl = mb_strlen($normalizedName);
$tl = mb_strlen($normalizedText);
if ($nl >= 3 && $tl > $nl) {
foreach ([$nl - 1, $nl, $nl + 1, $nl + 2] as $wl) {
if ($wl < 2 || $wl > $tl) continue;
for ($i = 0; $i + $wl <= $tl; $i++) {
$d = dice(mb_substr($normalizedText, $i, $wl), $normalizedName);
if ($d > $best) $best = $d;
}
}
}
return $best;
}

$nt = normalize_text($text);
$pdo = catalog_db();
$members = $pdo->query('SELECT id, name FROM photos_members')->fetchAll();
$kinds = $pdo->query('SELECT id, name FROM photos_kinds')->fetchAll();

$mScores = [];
foreach ($members as $m) {
$s = name_score($nt, normalize_text($m['name']));
if ($s >= 0.5) $mScores[$m['id']] = ['name' => $m['name'], 'score' => $s];
}
uasort($mScores, fn($a, $b) => $b['score'] <=> $a['score']);

// メンバーが特定できたら、その文字列を除いた残りで種別を評価する（精度向上）
$kindText = $nt;
$bestMember = $mScores? array_values($mScores)[0]: null;
if ($bestMember && $bestMember['score'] >= 0.6) {
$stripped = str_replace(normalize_text($bestMember['name']), '', $nt);
if ($stripped!== '') $kindText = $stripped;
}
$kScores = [];
foreach ($kinds as $k) {
$nk = normalize_kind($k['name']);
$s = max(name_score($kindText, $nk), name_score($nt, $nk) * 0.98);
if ($s >= 0.4) $kScores[$k['id']] = ['name' => $k['name'], 'score' => $s];
}
uasort($kScores, fn($a, $b) => $b['score'] <=> $a['score']);
$mScores = array_slice($mScores, 0, 4, true);
$kScores = array_slice($kScores, 0, 6, true);

$groups = [];
if ($mScores && $kScores) {
$mIds = implode(',', array_map('intval', array_keys($mScores)));
$kIds = implode(',', array_map('intval', array_keys($kScores)));
$rows = $pdo->query(
"SELECT id, member_id, kind_id, pose FROM photos_catalog
WHERE member_id IN ($mIds) AND kind_id IN ($kIds) ORDER BY id"
)->fetchAll();
$byCombo = [];
foreach ($rows as $r) {
$key = $r['member_id']. ':'. $r['kind_id'];
$byCombo[$key]['member_id'] = (int)$r['member_id'];
$byCombo[$key]['kind_id'] = (int)$r['kind_id'];
$byCombo[$key]['poses'][] = ['catalog_id' => (int)$r['id'], 'pose' => $r['pose']];
}
foreach ($byCombo as $g) {
$ms = $mScores[$g['member_id']]['score'];
$ks = $kScores[$g['kind_id']]['score'];
$score = 0.5 * $ms + 0.5 * $ks;
if ($score < 0.5) continue;
$g['member_name'] = $mScores[$g['member_id']]['name'];
$g['kind_name'] = $kScores[$g['kind_id']]['name'];
$g['member_score'] = round($ms, 3);
$g['kind_score'] = round($ks, 3);
$g['score'] = round($score, 3);
$groups[] = $g;
}
usort($groups, fn($a, $b) => $b['score'] <=> $a['score']);
$groups = array_slice($groups, 0, 8);
}

// 自動決定: トップが高スコアで、2位に十分な差があるとき
$auto = false;
if ($groups) {
$top = $groups[0]['score'];
$second = $groups[1]['score']?? 0.0;
$auto = $top >= 0.9 && ($top - $second) >= 0.12;
}

json_out([
'groups' => $groups,
'auto' => $auto,
'top_members' => array_map(fn($id, $v) => ['member_id' => $id] + $v, array_keys($mScores), array_values($mScores)),
'top_kinds' => array_map(fn($id, $v) => ['kind_id' => $id] + $v, array_keys($kScores), array_values($kScores)),
]);
