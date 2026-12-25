CREATE TABLE push_identity (
  id INTEGER PRIMARY KEY CHECK(id=1),
  publicKey TEXT NOT NULL,
  privateKey TEXT NOT NULL
) STRICT;
CREATE TABLE guest_push (
  guest TEXT PRIMARY KEY REFERENCES guest_sessions(digest) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  auth TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  subject TEXT NOT NULL
) STRICT;
PRAGMA user_version=3;
