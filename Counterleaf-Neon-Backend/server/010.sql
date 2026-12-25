ALTER TABLE restaurant ADD COLUMN invoice TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(invoice));
PRAGMA user_version=10;
