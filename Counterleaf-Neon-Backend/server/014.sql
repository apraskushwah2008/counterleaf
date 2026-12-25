ALTER TABLE guest_sessions ADD COLUMN seatToken TEXT;
CREATE TABLE installation(singleton INTEGER PRIMARY KEY CHECK(singleton=1),restaurantId TEXT UNIQUE NOT NULL) STRICT;
CREATE TABLE setup_invite(singleton INTEGER PRIMARY KEY CHECK(singleton=1),email TEXT NOT NULL,proof TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL,delivery TEXT NOT NULL) STRICT;
PRAGMA user_version=14;
