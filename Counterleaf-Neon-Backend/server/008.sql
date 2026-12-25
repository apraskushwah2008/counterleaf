ALTER TABLE restaurant ADD COLUMN delayMinutes INTEGER CHECK(delayMinutes BETWEEN 1 AND 1440);
PRAGMA user_version=8;
