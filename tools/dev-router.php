<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli-server') {
    http_response_code(404);
    exit;
}
$path = parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH);
$pages = ['', 'index', 'home', 'add', 'trade', 'messages', 'settings', 'wishlist'];
$page = is_string($path) ? preg_replace('~\.html$~', '', ltrim($path, '/')) : null;
if (in_array($page, $pages, true)) {
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store');
    readfile(__DIR__ . '/../index.html');
    return true;
}

// Serve only the public routes when Apache's .htaccess rules are unavailable.
if ($path === '/access.php' || $path === '/admin.php' || $path === '/offline-worker.js' || $path === '/assets/brand/google-drive.png' || $path === '/manifest.webmanifest') return false;
if (is_string($path) && (preg_match('~^/assets/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_.-]+\.(?:js|css|xml|png|webp|svg|jpg|woff2)$~D', $path)
    || preg_match('~^/api/(?:auth|catalog|drive|drive-callback|holdings|match|ocr|photo-format|trade|wishlist)\.php$~D', $path))) {
    return false;
}
http_response_code(404);
return true;
