CREATE TABLE IF NOT EXISTS wishlist (
    user_id BIGINT NOT NULL,
    catalog_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    PRIMARY KEY (user_id, catalog_id)
);
