CREATE TABLE guest_sessions (
  digest TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires INTEGER NOT NULL
) STRICT;
CREATE INDEX guest_expiry ON guest_sessions(expires);
-- A null owner denotes a legacy private link. Expiring a session must never
-- convert its orders into legacy links or delete the sale.
ALTER TABLE orders ADD COLUMN guest TEXT;
CREATE INDEX guest_history ON orders(guest, seat, created);
PRAGMA user_version=2;
