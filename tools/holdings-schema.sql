CREATE TABLE IF NOT EXISTS holdings_receipts (
    user_id BIGINT NOT NULL,
    operation_id CHAR(36) NOT NULL,
    payload_hash CHAR(64) NOT NULL,
    item_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, operation_id)
);

CREATE TABLE IF NOT EXISTS personal_holdings (
    user_id BIGINT NOT NULL,
    id CHAR(36) NOT NULL,
    member_name VARCHAR(80) NOT NULL,
    kind_name VARCHAR(160) NOT NULL,
    pose VARCHAR(32) NOT NULL,
    quantity INTEGER NOT NULL,
    vault_image_id VARCHAR(64),
    acquired_on VARCHAR(10),
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, id)
);
