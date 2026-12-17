<?php
declare(strict_types=1);

const TESSERACT_IMAGE_LIMIT = 4 * 1024 * 1024;

function tesseract_path(string $path, string $home): string {
    if (str_starts_with($path, '~/')) return $home === '' ? '' : $home . substr($path, 1);
    return str_starts_with($path, '/') ? $path : '';
}

function tesseract_config(): ?array {
    if (!function_exists('proc_open') || !function_exists('openssl_pkey_derive')) return null;
    $home = rtrim((string)getenv('HOME'), '/');
    if ($home === '' && function_exists('posix_getpwuid') && function_exists('posix_geteuid')) {
        $home = rtrim(posix_getpwuid(posix_geteuid())['dir'] ?? '', '/');
    }
    $binary = tesseract_path(env('OCR_TESSERACT_BIN', '~/tools/tesseract/bin/tesseract'), $home);
    $profile = env('OCR_TESSERACT_PROFILE', 'light');
    if (!in_array($profile, ['light', 'standard'], true) || !is_file($binary) || !is_executable($binary)) return null;
    $directory = dirname($binary, 2) . ($profile === 'standard' ? '/tessdata-standard' : '/share/tessdata');
    $data = tesseract_path(env('OCR_TESSERACT_DATA', $directory), $home);
    if ($data === '' || !is_readable($data . '/jpn.traineddata')) return null;
    return ['binary' => $binary, 'data' => $data, 'profile' => $profile];
}

/** Keep the same P-256 key across processes so browsers can encrypt requests. */
function tesseract_key(): OpenSSLAsymmetricKey {
    $path = app_root() . '/.data/ocr-tesseract.pem';
    $lock = @fopen($path . '.lock', 'c');
    if (!$lock) throw new RuntimeException('ocr_key_unavailable');
    try {
        if (!flock($lock, LOCK_EX)) throw new RuntimeException('ocr_key_unavailable');
        if (is_file($path)) {
            $pem = @file_get_contents($path);
            $key = $pem === false ? false : openssl_pkey_get_private($pem);
            if (!$key) throw new RuntimeException('ocr_key_unavailable');
            return $key;
        }
        $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        if (!$key || !openssl_pkey_export($key, $pem)) throw new RuntimeException('ocr_key_unavailable');
        $tmp = $path . '.' . bin2hex(random_bytes(8));
        $file = @fopen($tmp, 'xb');
        if (!$file) throw new RuntimeException('ocr_key_unavailable');
        try {
            if (!chmod($tmp, 0600) || fwrite($file, $pem) !== strlen($pem) || !fflush($file) || !rename($tmp, $path)) {
                throw new RuntimeException('ocr_key_unavailable');
            }
        } finally {
            fclose($file);
            if (is_file($tmp)) @unlink($tmp);
        }
        return $key;
    } finally {
        fclose($lock);
    }
}

function tesseract_jwk(OpenSSLAsymmetricKey $key): array {
    $ec = openssl_pkey_get_details($key)['ec'] ?? [];
    if (($ec['curve_name'] ?? '') !== 'prime256v1' || !isset($ec['x'], $ec['y'])) throw new RuntimeException('ocr_key_unavailable');
    $encode = static fn(string $coordinate): string => rtrim(strtr(base64_encode(str_pad($coordinate, 32, "\0", STR_PAD_LEFT)), '+/', '-_'), '=');
    return ['kty' => 'EC', 'crv' => 'P-256', 'x' => $encode($ec['x']), 'y' => $encode($ec['y'])];
}

function tesseract_shared_key(array $jwk): string {
    if (($jwk['kty'] ?? null) !== 'EC' || ($jwk['crv'] ?? null) !== 'P-256') throw new InvalidArgumentException('invalid_ocr_request');
    $point = '';
    foreach (['x', 'y'] as $axis) {
        $value = $jwk[$axis] ?? null;
        if (!is_string($value) || !preg_match('/^[a-zA-Z0-9_-]{43}$/D', $value)) throw new InvalidArgumentException('invalid_ocr_request');
        $bin = base64_decode(strtr($value, '-_', '+/'), true);
        if ($bin === false || strlen($bin) !== 32) throw new InvalidArgumentException('invalid_ocr_request');
        $point .= $bin;
    }
    // DER SubjectPublicKeyInfo for an uncompressed point on prime256v1.
    $prefix = hex2bin('3059301306072a8648ce3d020106082a8648ce3d03010703420004');
    $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($prefix . $point), 64, "\n") . "-----END PUBLIC KEY-----\n";
    $peer = openssl_pkey_get_public($pem);
    if (!$peer) throw new InvalidArgumentException('invalid_ocr_request');
    $shared = openssl_pkey_derive($peer, tesseract_key());
    if ($shared === false || strlen($shared) !== 32) throw new InvalidArgumentException('invalid_ocr_request');
    return $shared;
}

function tesseract_read(array $config, string $image, bool $singleBlock): array {
    if (strlen($image) > TESSERACT_IMAGE_LIMIT) throw new InvalidArgumentException('too_large');
    $size = @getimagesizefromstring($image);
    if (!$size || !in_array($size[2], [IMAGETYPE_JPEG, IMAGETYPE_PNG, IMAGETYPE_WEBP], true)
        || $size[0] > 5000 || $size[1] > 5000 || $size[0] * $size[1] > 12000000) {
        throw new InvalidArgumentException('invalid_ocr_image');
    }
    $command = [$config['binary'], 'stdin', 'stdout', '-l', 'jpn', '--tessdata-dir', $config['data']];
    // The photo footer is a single block; whole screenshots keep Tesseract's page detection.
    if ($singleBlock) array_push($command, '--psm', '6');
    $environment = getenv();
    $environment['OMP_THREAD_LIMIT'] = '1';
    $text = ocr_cli_run($command, $image, 20, $environment);
    if ($text === null || !preg_match('//u', $text)) throw new RuntimeException('ocr_server_error');
    $lines = preg_split('/\R/u', trim($text), -1, PREG_SPLIT_NO_EMPTY);
    return [
        'text' => implode("\n", $lines),
        'lines' => array_map(static fn(string $line): array => ['text' => $line], $lines),
        'engine' => 'tesseract', 'profile' => $config['profile'],
    ];
}

function tesseract_e2e(array $config, array $request): array {
    $epk = $request['epk'] ?? null;
    $encodedIv = $request['iv'] ?? null;
    $encodedImage = $request['ct'] ?? null;
    if (!is_array($epk) || !is_string($encodedIv) || !is_string($encodedImage)
        || strlen($encodedIv) !== 16 || strlen($encodedImage) > 4 * (int)ceil((TESSERACT_IMAGE_LIMIT + 16) / 3)) {
        throw new InvalidArgumentException('invalid_ocr_request');
    }
    $iv = base64_decode($encodedIv, true);
    $cipher = base64_decode($encodedImage, true);
    if ($iv === false || $cipher === false || strlen($iv) !== 12 || strlen($cipher) <= 16) {
        throw new InvalidArgumentException('invalid_ocr_request');
    }
    $key = tesseract_shared_key($epk);
    $image = openssl_decrypt(substr($cipher, 0, -16), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, substr($cipher, -16));
    if ($image === false) throw new InvalidArgumentException('invalid_ocr_request');
    $result = tesseract_read($config, $image, ($request['layout'] ?? null) === 'block');
    $iv = random_bytes(12);
    $encrypted = openssl_encrypt(json_encode($result, JSON_THROW_ON_ERROR), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag);
    if ($encrypted === false) throw new RuntimeException('ocr_server_error');
    return ['iv' => base64_encode($iv), 'ct' => base64_encode($encrypted . $tag)];
}
