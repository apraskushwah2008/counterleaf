CREATE TABLE backups(name TEXT PRIMARY KEY, checksum TEXT NOT NULL, created INTEGER NOT NULL, actor TEXT NOT NULL, safety INTEGER NOT NULL) STRICT;
CREATE TABLE order_sequence(id INTEGER PRIMARY KEY CHECK(id=1), high INTEGER NOT NULL) STRICT;
INSERT INTO order_sequence VALUES(1,coalesce((SELECT max(id) FROM orders),0));
CREATE TRIGGER order_high AFTER INSERT ON orders BEGIN UPDATE order_sequence SET high=max(high,NEW.id); END;
PRAGMA user_version=7;
