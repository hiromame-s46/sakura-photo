-- 生写真管理ツール schema (MySQL 8+)
-- SQLite 版は schema.sqlite.sql。切り替えは .env の DB_DSN で行う。

CREATE TABLE IF NOT EXISTS users (
  id            BIGINT PRIMARY KEY AUTO_INCREMENT,
  username      VARCHAR(191) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS members (
  id         INT PRIMARY KEY,
  name       VARCHAR(191) NOT NULL,
  generation INT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS kinds (
  id   INT PRIMARY KEY,
  name VARCHAR(500) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS catalog (
  id        INT PRIMARY KEY,
  member_id INT NOT NULL,
  kind_id   INT NOT NULL,
  pose      VARCHAR(16) NOT NULL,
  UNIQUE KEY uq_catalog (member_id, kind_id, pose),
  KEY idx_catalog_member (member_id),
  KEY idx_catalog_kind (kind_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS holdings (
  id             BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id        BIGINT NOT NULL,
  catalog_id     INT NOT NULL,
  quantity       INT NOT NULL DEFAULT 1,
  vault_image_id VARCHAR(64) NULL,
  acquired_on    DATE NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_holdings_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Google Drive 接続（refresh token はペッパー由来の鍵で暗号化して保存）
CREATE TABLE IF NOT EXISTS photos_drive_connections (
  user_id           BIGINT PRIMARY KEY,
  google_sub        VARCHAR(191) NULL,
  email             VARCHAR(254) NULL,
  refresh_token_enc TEXT NOT NULL,
  folder_id         VARCHAR(191) NULL,
  created_at        VARCHAR(32) NOT NULL,
  updated_at        VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS photos_drive_states (
  state_hash   VARCHAR(64) PRIMARY KEY,
  user_id      BIGINT NOT NULL,
  verifier_enc TEXT NOT NULL,
  expires_at   BIGINT NOT NULL,
  created_at   VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
