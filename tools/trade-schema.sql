-- SQLite / MySQL。既存の写真・Vault テーブルへの変更は不要。
CREATE TABLE IF NOT EXISTS trade_listings (
    user_id BIGINT NOT NULL PRIMARY KEY,
    token CHAR(32) NOT NULL UNIQUE,
    revision INTEGER NOT NULL,
    live_date CHAR(10),
    payload MEDIUMTEXT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS trade_contacts (
    user_id BIGINT NOT NULL PRIMARY KEY,
    contact VARCHAR(15) NOT NULL
);

CREATE TABLE IF NOT EXISTS trade_reports (
    reporter_id BIGINT NOT NULL,
    listing_token CHAR(32) NOT NULL,
    listing_owner_id BIGINT NOT NULL,
    reason TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    mail_sent INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (reporter_id, listing_token)
);

CREATE TABLE IF NOT EXISTS trade_exchanges (
    token CHAR(32) NOT NULL PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    partner_id BIGINT,
    listing_token CHAR(32) NOT NULL,
    listing_revision INTEGER NOT NULL,
    payload MEDIUMTEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    completed_at BIGINT,
    partner_name VARCHAR(80),
    code CHAR(8),
    join_user BIGINT,
    join_name VARCHAR(80),
    join_otp CHAR(4),
    join_at BIGINT,
    join_tries INTEGER NOT NULL DEFAULT 0
);

-- Completed exchanges only; one rating per participant per exchange.
CREATE TABLE IF NOT EXISTS trade_reviews (
    exchange_token CHAR(32) NOT NULL,
    reviewer_id BIGINT NOT NULL,
    recipient_id BIGINT NOT NULL,
    rating SMALLINT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (exchange_token, reviewer_id)
);

CREATE TABLE IF NOT EXISTS trade_exchange_images (
    exchange_token CHAR(32) NOT NULL,
    sender_id BIGINT NOT NULL,
    catalog_id BIGINT NOT NULL,
    webp MEDIUMBLOB,
    saved_at BIGINT,
    PRIMARY KEY (exchange_token, sender_id, catalog_id)
);

CREATE TABLE IF NOT EXISTS trade_listing_images (
    listing_token CHAR(32) NOT NULL,
    owner_id BIGINT NOT NULL,
    catalog_id BIGINT NOT NULL,
    webp MEDIUMBLOB NOT NULL,
    PRIMARY KEY (listing_token, catalog_id)
);

CREATE TABLE IF NOT EXISTS trade_exchange_image_uploads (
    exchange_token CHAR(32) NOT NULL,
    recipient_id BIGINT NOT NULL,
    catalog_id BIGINT NOT NULL,
    drive_file_id VARCHAR(58) NOT NULL,
    PRIMARY KEY (exchange_token, recipient_id, catalog_id)
);

CREATE TABLE IF NOT EXISTS trade_report_notifications (
    reporter_id BIGINT NOT NULL,
    listing_token CHAR(32) NOT NULL,
    due_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (reporter_id, listing_token)
);

-- 交換予定: 事前に「誰と・どこで・何を」交換するか登録する。
-- status='planned' の間、その譲は確定として募集の残り枚数から差し引かれる。
CREATE TABLE IF NOT EXISTS trade_plans (
    id CHAR(32) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    partner_user_id BIGINT,
    partner_name VARCHAR(80) NOT NULL,
    partner_contact VARCHAR(15) NOT NULL DEFAULT '',
    meet_date CHAR(10),
    meet_time CHAR(5),
    place VARCHAR(120) NOT NULL DEFAULT '',
    note VARCHAR(220) NOT NULL DEFAULT '',
    give MEDIUMTEXT NOT NULL,
    want MEDIUMTEXT NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'planned',
    reflect_listing INTEGER,
    peer_reflect_listing INTEGER,
    exchange_token CHAR(32),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
-- 郵送の進み具合・画像の受け渡し・旧版の共有の交換予定の列は、
-- api/trade-plans.php の ensure_trade_plans_table が初回に ALTER TABLE で足す
--   shipped_at / received_at / tracking / share_images
--   thread_id（共有の予定の会話）/ revision / edited_by / owner_confirmed / peer_confirmed（受け渡し完了を押した revision）
--   peer_share_images / peer_shipped_at / peer_received_at / peer_tracking（相手側）/ owner_hidden / peer_hidden

-- 公開コメント。旧チャットの内容は移行しない。
CREATE TABLE IF NOT EXISTS trade_public_comments (
    listing_token CHAR(32) NOT NULL,
    id CHAR(24) NOT NULL,
    user_id BIGINT NOT NULL,
    author VARCHAR(32) NOT NULL,
    body TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (listing_token, created_at, id),
    UNIQUE (id),
    FOREIGN KEY (listing_token) REFERENCES trade_listings(token) ON UPDATE CASCADE ON DELETE CASCADE
);

-- 削除された親の本文や投稿者は残さない。同じ募集かどうかは投稿時に確認する。
CREATE TABLE IF NOT EXISTS trade_comment_replies (
    comment_id CHAR(24) NOT NULL PRIMARY KEY,
    parent_id CHAR(24) NOT NULL,
    FOREIGN KEY (comment_id) REFERENCES trade_public_comments(id) ON DELETE CASCADE
);
