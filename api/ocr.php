<?php
/**
 * OCR プロキシ（読み取り系統）
 *
 * 読み取り系統は保存系統と分離する（設計メモ参照）。画像は端末から
 * 暗号化（ECDH P-256 + AES-256-GCM）で送られる。Tesseract モードでは
 * PHP がメモリ内で復号して Tesseract の標準入力へ送り、他のモードでは暗号文を中継する。
 *
 * バックエンドは .env で切替:
 *  - Tesseract モード (OCR_MODE=tesseract): 配列引数の proc_open で直接起動。
 *  - CLI モード (OCR_MODE=cli, OCR_CLI=<run.sh へのパス>):
 *    共用サーバー向け。RapidOCR をリクエスト毎に CLI 起動する。
 *  - HTTP モード (OCR_SERVER_URL=http://127.0.0.1:8731/ocr):
 *    PP-OCRv6 専用サーバー（server-ocr/app.py）が常駐している環境向け。
 *
 * GET  /api/ocr.php?action=capabilities → {configured, e2e}
 * GET  /api/ocr.php?action=pubkey       → OCR 側の公開鍵 (JWK) を中継
 * POST /api/ocr.php?action=e2e {epk, iv, ct} → {iv, ct}（暗号化された結果）
 * POST /api/ocr.php (multipart: image)  → 平文（互換・デバッグ用）
 *
 * 未設定なら capabilities は false、他は 503。
 * 写真の追加画面では手入力で続行できる。
 */
declare(strict_types=1);
require __DIR__ . '/bootstrap.php';
require_user_id();

$action = $_GET['action'] ?? '';
$url = env('OCR_SERVER_URL'); // 例: http://127.0.0.1:8731/ocr
$base = preg_replace('#/ocr$#', '', $url);
$cli = env('OCR_CLI');
$mode = env('OCR_MODE');
$isCli = $mode === 'cli' || ($mode === '' && $cli !== '' && $url === '');
$tokenHeader = env('OCR_SERVER_TOKEN') !== '' ? 'X-OCR-Token: ' . env('OCR_SERVER_TOKEN') : null;

/** CLI を起動し、stdin を流し込んで stdout を受け取る（タイムアウト付き）。 */
function ocr_cli_run(array $command, ?string $stdinData, int $timeoutSec = 120, ?array $environment = null): ?string {
    $proc = @proc_open($command, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, $environment);
    if (!is_resource($proc)) return null;
    foreach ($pipes as $p) stream_set_blocking($p, false);
    $in = $stdinData ?? '';
    $inOff = 0;
    $out = '';
    $stdinOpen = $in !== '';
    if (!$stdinOpen) fclose($pipes[0]);
    $deadline = microtime(true) + $timeoutSec;
    $exitCode = null;
    while (microtime(true) < $deadline) {
        $read = [$pipes[1], $pipes[2]];
        $write = $stdinOpen ? [$pipes[0]] : null;
        $except = null;
        if (@stream_select($read, $write, $except, 0, 200000) === false) break;
        if ($write) {
            $w = @fwrite($pipes[0], substr($in, $inOff, 8192));
            if ($w !== false) $inOff += $w;
            if ($w === false || $inOff >= strlen($in)) { fclose($pipes[0]); $stdinOpen = false; }
        }
        foreach ($read as $r) {
            if ($r === $pipes[1]) $out .= fread($r, 65536) ?: '';
            else fread($r, 65536); // stderr は読み捨てる
        }
        if (strlen($out) > 2 * 1024 * 1024) break;
        $status = proc_get_status($proc);
        if (!$status['running']) {
            $out .= stream_get_contents($pipes[1], 2 * 1024 * 1024 + 1 - strlen($out)) ?: '';
            $exitCode = $status['exitcode'];
            break;
        }
    }
    if ($exitCode === null) proc_terminate($proc, 9);
    if ($stdinOpen) fclose($pipes[0]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    proc_close($proc);
    return $exitCode === 0 && strlen($out) <= 2 * 1024 * 1024 ? $out : null;
}

function ocr_forward(string $target, ?string $jsonBody, ?array $headers, int $timeout = 90): array {
    $ch = curl_init($target);
    $opts = [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => $timeout,
    ];
    if ($jsonBody !== null) {
        $opts[CURLOPT_POST] = true;
        $opts[CURLOPT_POSTFIELDS] = $jsonBody;
        $headers = array_merge($headers ?? [], ['Content-Type: application/json']);
    }
    if ($headers) $opts[CURLOPT_HTTPHEADER] = array_values(array_filter($headers));
    curl_setopt_array($ch, $opts);
    $res = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    return [$res, $code];
}

if ($mode === 'tesseract') {
    require __DIR__ . '/ocr-tesseract.php';
    $config = tesseract_config();
    if ($action === 'capabilities') {
        json_out(['configured' => $config !== null, 'e2e' => $config !== null, 'engine' => 'tesseract', 'profile' => $config['profile'] ?? null]);
    }
    if (!$config) json_out(['error' => 'ocr_server_not_configured', 'fallback' => true], 503);
    try {
        if ($action === 'pubkey') json_out(tesseract_jwk(tesseract_key()));
        if ($action === 'e2e') json_out(tesseract_e2e($config, json_post(6 * 1024 * 1024)));
        if ($action !== '') json_out(['error' => 'unknown_action'], 400);
        $file = $_FILES['image'] ?? [];
        if (in_array($file['error'] ?? null, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)
            || (int)($file['size'] ?? 0) > TESSERACT_IMAGE_LIMIT) json_out(['error' => 'too_large'], 413);
        if (($file['error'] ?? null) !== UPLOAD_ERR_OK || !is_uploaded_file($file['tmp_name'])) json_out(['error' => 'image_required'], 400);
        $image = file_get_contents($file['tmp_name'], false, null, 0, TESSERACT_IMAGE_LIMIT + 1);
        if ($image === false) json_out(['error' => 'invalid_ocr_image'], 400);
        json_out(tesseract_read($config, $image, false));
    } catch (InvalidArgumentException $error) {
        json_out(['error' => $error->getMessage(), 'fallback' => true], $error->getMessage() === 'too_large' ? 413 : 400);
    } catch (RuntimeException $error) {
        json_out(['error' => 'ocr_server_error', 'fallback' => true], 502);
    }
}

$configured = $isCli ? $cli !== '' : $url !== '';
if ($action === 'capabilities') {
    json_out(['configured' => $configured, 'e2e' => $configured]);
}
if (!$configured) {
    json_out(['error' => 'ocr_server_not_configured', 'fallback' => true], 503);
}

if ($action === 'pubkey') {
    if ($isCli) {
        $out = ocr_cli_run([$cli, 'pubkey'], null, 30);
        $data = $out !== null ? json_decode($out, true) : null;
        if (!is_array($data)) json_out(['error' => 'ocr_server_error', 'fallback' => true], 502);
        json_out($data);
    }
    [$res, $code] = ocr_forward($base . '/pubkey', null, [$tokenHeader], 15);
    if ($res === false || $code !== 200) {
        json_out(['error' => 'ocr_server_error', 'fallback' => true, 'upstream' => $code], 502);
    }
    $data = json_decode($res, true);
    if (!is_array($data)) json_out(['error' => 'ocr_server_bad_response'], 502);
    json_out($data);
}

if ($action === 'e2e') {
    $raw = file_get_contents('php://input') ?: '';
    if ($isCli) {
        $out = ocr_cli_run([$cli, 'ocr-e2e'], $raw);
        $data = $out !== null ? json_decode($out, true) : null;
        if (!is_array($data) || !isset($data['iv'], $data['ct'])) {
            json_out(['error' => 'ocr_server_error', 'fallback' => true], 502);
        }
        json_out($data);
    }
    [$res, $code] = ocr_forward($base . '/ocr-e2e', $raw, [$tokenHeader]);
    if ($res === false || $code !== 200) {
        json_out(['error' => 'ocr_server_error', 'fallback' => true, 'upstream' => $code], 502);
    }
    $data = json_decode($res, true);
    if (!is_array($data) || !isset($data['iv'], $data['ct'])) {
        json_out(['error' => 'ocr_server_bad_response', 'fallback' => true], 502);
    }
    json_out($data);
}

// 平文（互換・デバッグ用）
if (!isset($_FILES['image']) || $_FILES['image']['error'] !== UPLOAD_ERR_OK) {
    json_out(['error' => 'image_required'], 400);
}
if ($isCli) {
    $raw = file_get_contents($_FILES['image']['tmp_name']) ?: '';
    $out = ocr_cli_run([$cli, 'ocr'], $raw);
    $data = $out !== null ? json_decode($out, true) : null;
    if (!is_array($data)) json_out(['error' => 'ocr_server_error', 'fallback' => true], 502);
    $data['engine'] = 'rapidocr-cli';
    json_out($data);
}
$ch = curl_init($url);
curl_setopt_array($ch, [
    CURLOPT_POST           => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT        => 90,
    CURLOPT_POSTFIELDS     => [
        'image' => new CURLFile($_FILES['image']['tmp_name'], 'image/jpeg', 'strip.jpg'),
    ],
    CURLOPT_HTTPHEADER     => array_filter([$tokenHeader]),
]);
$res = curl_exec($ch);
$code = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
if ($res === false || $code !== 200) {
    json_out(['error' => 'ocr_server_error', 'fallback' => true, 'upstream' => $code], 502);
}
$data = json_decode($res, true);
if (!is_array($data)) json_out(['error' => 'ocr_server_bad_response', 'fallback' => true], 502);
$data['engine'] = 'ppocrv6-server';
json_out($data);
