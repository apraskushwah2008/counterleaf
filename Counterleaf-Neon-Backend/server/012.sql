CREATE TABLE loyalty_sessions(visit TEXT PRIMARY KEY REFERENCES guest_sessions(digest) ON DELETE CASCADE,member TEXT NOT NULL) STRICT;
CREATE INDEX active_member ON loyalty_sessions(member);
CREATE TABLE loyalty_codes(visit TEXT NOT NULL, member TEXT NOT NULL, proof TEXT PRIMARY KEY,expires INTEGER NOT NULL,attempts INTEGER NOT NULL) STRICT;
CREATE INDEX code_expiry ON loyalty_codes(member,expires);
CREATE TABLE loyalty_orders(sale INTEGER PRIMARY KEY REFERENCES orders(id),member TEXT NOT NULL,discount INTEGER NOT NULL DEFAULT 0 CHECK(discount>=0),reward INTEGER NOT NULL DEFAULT 0 CHECK(reward IN(0,1)),UNIQUE(sale,member)) STRICT;
CREATE INDEX loyalty_member ON loyalty_orders(member);
CREATE TABLE loyalty_visits(member TEXT NOT NULL,day TEXT NOT NULL,sale INTEGER UNIQUE NOT NULL REFERENCES bills(sale),ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 31),completed INTEGER NOT NULL,PRIMARY KEY(member,day),FOREIGN KEY(sale,member) REFERENCES loyalty_orders(sale,member)) STRICT;
CREATE UNIQUE INDEX visit_number ON loyalty_visits(member,substr(day,1,7),ordinal);
PRAGMA user_version=12;
