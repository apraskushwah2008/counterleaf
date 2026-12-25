CREATE TABLE customers(id INTEGER PRIMARY KEY,email TEXT NOT NULL UNIQUE,created INTEGER NOT NULL,member TEXT UNIQUE) STRICT;
CREATE TABLE customer_entries(id INTEGER PRIMARY KEY,customer INTEGER NOT NULL REFERENCES customers(id),entered INTEGER NOT NULL,floorName TEXT,tableName TEXT) STRICT;
CREATE INDEX entries_by_customer ON customer_entries(customer,entered);
CREATE TABLE customer_orders(sale INTEGER PRIMARY KEY REFERENCES orders(id),customer INTEGER NOT NULL REFERENCES customers(id)) STRICT;
CREATE INDEX orders_by_customer ON customer_orders(customer);

INSERT INTO customers(email,created,member)
SELECT g.email,min(g.expires)-36000000,max(l.member) FROM guest_sessions g LEFT JOIN loyalty_sessions l ON l.visit=g.digest GROUP BY g.email;
INSERT INTO customer_entries(customer,entered) SELECT c.id,g.expires-36000000 FROM guest_sessions g JOIN customers c ON c.email=g.email;
INSERT INTO customer_orders SELECT o.id,c.id FROM orders o JOIN guest_sessions g ON g.digest=o.guest JOIN customers c ON c.email=g.email;
INSERT OR IGNORE INTO customer_orders SELECT l.sale,c.id FROM loyalty_orders l JOIN customers c ON c.member=l.member;
PRAGMA user_version=13;
