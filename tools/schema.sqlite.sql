-- 生写真管理ツール schema (SQLite)
-- MySQL 版は schema.mysql.sql。アプリ側は PDO 経由なので接続先を .env で切り替える。

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS members (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  generation INTEGER
);

CREATE TABLE IF NOT EXISTS kinds (
  id   INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS catalog (
  id        INTEGER PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id),
  kind_id   INTEGER NOT NULL REFERENCES kinds(id),
  pose      TEXT NOT NULL,
  UNIQUE (member_id, kind_id, pose)
);
CREATE INDEX IF NOT EXISTS idx_catalog_member ON catalog(member_id);
CREATE INDEX IF NOT EXISTS idx_catalog_kind   ON catalog(kind_id);

-- 所持データ（通常DB・平文）: 何を何枚持っているか
CREATE TABLE IF NOT EXISTS holdings (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL,
  catalog_id     INTEGER NOT NULL, -- 正本は共有MySQLのカタログ。ローカルのcatalogは古くなるため外部キーにしない
  quantity       INTEGER NOT NULL DEFAULT 1,
  vault_image_id TEXT,
  acquired_on    TEXT, -- 取得日（日本時間 YYYY-MM-DD）。初めて登録した日。利用者が変更できる
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_holdings_user ON holdings(user_id);
