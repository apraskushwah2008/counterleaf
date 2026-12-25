ALTER TABLE staff ADD COLUMN role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','cashier','kitchen'));
CREATE TABLE audit (
 id INTEGER PRIMARY KEY, at INTEGER NOT NULL, day TEXT NOT NULL, actor TEXT NOT NULL,
 action TEXT NOT NULL, entity TEXT NOT NULL, target TEXT NOT NULL, reason TEXT NOT NULL,
 previous TEXT, result TEXT
) STRICT;
CREATE INDEX audit_day ON audit(day,id);
CREATE INDEX audit_entity ON audit(entity,target,id);

PRAGMA user_version=5;
