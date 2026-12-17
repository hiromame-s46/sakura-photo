<?php
/**
 * カタログ参照（手動選択・検索用）
 * GET /api/catalog.php?action=members
 * GET /api/catalog.php?action=kinds&q=衣装
 * GET /api/catalog.php?action=search&q=山﨑   … メンバー名/種別名で組合せ検索
 * GET /api/catalog.php?action=combos&member_id=1&kind_id=2
 * GET /api/catalog.php?action=member_kinds&member=...
 * GET /api/catalog.php?action=kind_members&kind=...
 */
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
require_user_id();

$action = $_GET['action'] ?? '';
$pdo = catalog_db();

if ($action === 'members') {
    $rows = $pdo->query('SELECT id, name, generation FROM photos_members ORDER BY id')->fetchAll();
    $keyFor = static fn(string $name): string => strtr(str_replace([' ', '　'], '', $name), ['﨑' => '崎']);
    $readings = [];
    $memberIds = json_decode(@file_get_contents(__DIR__ . '/../../data/member-id.json') ?: '{}', true);
    foreach ($memberIds['members'] ?? [] as $member) {
        $readings[$keyFor($member['name'])] = $member['kana'] ?? '';
    }
    $roster = json_decode(@file_get_contents(__DIR__ . '/../../data/member.json') ?: '{}', true);
    $active = [];
    foreach (is_array($roster) ? $roster : [] as $name => $profile) {
        $key = $keyFor($name);
        $active[$key] = true;
        if (!empty($profile['kana'])) $readings[$key] = $profile['kana'];
    }
    foreach ($rows as &$r) {
        $key = $keyFor($r['name']);
        $r['kana'] = $readings[$key] ?? '';
        $r['graduated'] = $active && !isset($active[$key]) ? 1 : 0;
    }
    unset($r);
    json_out(['members' => $rows]);
}

if ($action === 'kinds') {
    $q = trim((string)($_GET['q'] ?? ''));
    if ($q === '') {
        json_out(['kinds' => $pdo->query('SELECT id, name FROM photos_kinds ORDER BY id')->fetchAll()]);
    }
    $stmt = $pdo->prepare("SELECT id, name FROM photos_kinds WHERE name LIKE :q ESCAPE '!' ORDER BY id LIMIT 100");
    $stmt->execute([':q' => '%' . strtr($q, ['!' => '!!', '%' => '!%', '_' => '!_']) . '%']);
    json_out(['kinds' => $stmt->fetchAll()]);
}

if ($action === 'combos') {
    $stmt = $pdo->prepare('SELECT id AS catalog_id, pose FROM photos_catalog WHERE member_id = :m AND kind_id = :k ORDER BY id');
    $stmt->execute([':m' => (int)($_GET['member_id'] ?? 0), ':k' => (int)($_GET['kind_id'] ?? 0)]);
    json_out(['poses' => $stmt->fetchAll()]);
}

if ($action === 'member_kinds' || $action === 'kind_members') {
    $byMember = $action === 'member_kinds';
    $name = trim((string)($_GET[$byMember ? 'member' : 'kind'] ?? ''));
    if ($name === '') json_out(['groups' => []]);
    $field = $byMember ? 'm.name' : 'k.name';
    $order = $byMember ? 'c.kind_id' : 'c.member_id';
    $stmt = $pdo->prepare(
        'SELECT c.member_id, m.name AS member_name, c.kind_id, k.name AS kind_name,
                c.id AS catalog_id, c.pose
         FROM photos_catalog c
         JOIN photos_members m ON m.id = c.member_id
         JOIN photos_kinds k ON k.id = c.kind_id
         WHERE ' . $field . ' = :name
         ORDER BY ' . $order . ', c.id'
    );
    $stmt->execute([':name' => $name]);
    $groups = [];
    foreach ($stmt->fetchAll() as $r) {
        $key = $r['member_id'] . ':' . $r['kind_id'];
        if (!isset($groups[$key])) {
            $groups[$key] = [
                'member_id' => (int)$r['member_id'], 'member_name' => $r['member_name'],
                'kind_id' => (int)$r['kind_id'], 'kind_name' => $r['kind_name'], 'poses' => [],
            ];
        }
        $groups[$key]['poses'][] = ['catalog_id' => (int)$r['catalog_id'], 'pose' => $r['pose']];
    }
    json_out(['groups' => array_values($groups)]);
}

if ($action === 'search') {
    $q = trim((string)($_GET['q'] ?? ''));
    if ($q === '') json_out(['groups' => []]);
    // スペースで分割し、各トークンが「メンバー名か種別名」に含まれれば一致（AND検索）。
    // 異体字（﨑/崎など）は正規化してから比べる。
    $normalize = function (string $s): string {
        if (class_exists('Normalizer')) $s = Normalizer::normalize($s, Normalizer::FORM_KC) ?: $s;
        $s = mb_convert_kana($s, 'asKV', 'UTF-8');
        $s = strtr($s, [
            '﨑' => '崎', '髙' => '高', '澤' => '沢', '齋' => '斉', '齊' => '斉',
            '邊' => '辺', '邉' => '辺', '嶋' => '島', '廣' => '広', '濱' => '浜',
            '櫻' => '桜', '瀧' => '滝', '遥' => '遙',
        ]);
        return mb_strtolower($s, 'UTF-8');
    };
    $tokens = array_values(array_filter(
        array_map($normalize, preg_split('/\s+/u', $q, -1, PREG_SPLIT_NO_EMPTY)),
        fn($t) => $t !== ''
    ));
    if (!$tokens) json_out(['groups' => []]);
    // 正規化はメンバー・種別ごとに一度だけ行い、ペアごとに繰り返さない。
    // 候補の（メンバー, 種別）ペアを先に絞り、ポーズは表示する40件分だけ取得する。
    $members = [];
    $memberHay = [];
    foreach ($pdo->query('SELECT id, name FROM photos_members')->fetchAll() as $r) {
        $members[(int)$r['id']] = $r['name'];
        $memberHay[(int)$r['id']] = $normalize($r['name']);
    }
    $kinds = [];
    $kindHay = [];
    foreach ($pdo->query('SELECT id, name FROM photos_kinds')->fetchAll() as $r) {
        $kinds[(int)$r['id']] = $r['name'];
        $kindHay[(int)$r['id']] = $normalize($r['name']);
    }
    $pairs = $pdo->query(
        'SELECT DISTINCT member_id, kind_id FROM photos_catalog ORDER BY member_id, kind_id'
    )->fetchAll();
    $matched = [];
    foreach ($pairs as $pair) {
        $member = $members[(int)$pair['member_id']] ?? null;
        $kind = $kinds[(int)$pair['kind_id']] ?? null;
        if ($member === null || $kind === null) continue;
        $hay = $memberHay[(int)$pair['member_id']] . $kindHay[(int)$pair['kind_id']];
        foreach ($tokens as $t) {
            if (mb_strpos($hay, $t) === false) continue 2;
        }
        $matched[] = [(int)$pair['member_id'], (int)$pair['kind_id']];
        if (count($matched) >= 40) break;
    }
    if (!$matched) json_out(['groups' => []]);
    $groups = [];
    foreach ($matched as [$memberId, $kindId]) {
        $groups[$memberId . ':' . $kindId] = [
            'member_id' => $memberId, 'member_name' => $members[$memberId],
            'kind_id' => $kindId, 'kind_name' => $kinds[$kindId], 'poses' => [],
        ];
    }
    $placeholders = implode(',', array_fill(0, count($matched), '(?,?)'));
    $stmt = $pdo->prepare(
        'SELECT member_id, kind_id, id AS catalog_id, pose FROM photos_catalog
         WHERE (member_id, kind_id) IN (' . $placeholders . ')
         ORDER BY member_id, kind_id, id'
    );
    $stmt->execute(array_merge(...$matched));
    foreach ($stmt->fetchAll() as $r) {
        $groups[$r['member_id'] . ':' . $r['kind_id']]['poses'][] =
            ['catalog_id' => (int)$r['catalog_id'], 'pose' => $r['pose']];
    }
    json_out(['groups' => array_values($groups)]);
}

json_out(['error' => 'unknown_action'], 400);
