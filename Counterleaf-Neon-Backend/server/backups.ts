import { PgStore } from "./postgres.ts";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { DatabaseSync } from "node:sqlite";
import { resolve, dirname, join, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  lstatSync,
  openSync,
  closeSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  database,
  tenant,
  check,
  one,
  run,
  tx,
  all,
  migrate,
  schemaVersion,
  field,
  Problem,
} from "./db.ts";
import { audit } from "./audit.ts";
import { verify, identity, session } from "./auth.ts";
import { schedule } from "./orders.ts";
import { resetStreams } from "./live.ts";
const localDir = resolve(
  process.env.BACKUP_DIR ||
    join(dirname(process.env.DB_PATH || "data/restaurant.sqlite"), "backups"),
);
const folder = () => (tenant() ? join(tenant()!.root, "backups") : localDir);
export const business = [
  "restaurant",
  "floors",
  "tables",
  "categories",
  "dishes",
  "dish_photos",
  "invoice_logos",
  "orders",
  "items",
  "bills",
  "loyalty_orders",
  "loyalty_visits",
  "customers",
  "customer_entries",
  "customer_orders",
  "expenses",
  "closes",
  "exports",
];
function directory() {
  mkdirSync(folder(), { recursive: true });
  for (const root of [
    "dist",
    "public",
    "frontend/public",
    "frontend/dist",
    "../frontend/public",
    "../frontend/dist",
  ]) {
    const rel = relative(resolve(root), realpathSync(folder()));
    check(
      rel.startsWith("..\\") || rel.startsWith("../") || isAbsolute(rel),
      "Choose a private backup folder.",
    );
  }
}
export function checksum(path: string) {
  const fd = openSync(path, "r"),
    h = createHash("sha256"),
    buf = Buffer.alloc(65536);
  try {
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0)
      h.update(buf.subarray(0, n));
    return h.digest("hex");
  } finally {
    closeSync(fd);
  }
}
function validate() {
  const t = tenant();
  if (t)
    check(
      one(
        "SELECT 1 FROM snap.sqlite_master WHERE type='table' AND name='installation'",
      ) && one("SELECT 1 FROM snap.installation WHERE restaurantId=?", t.id),
      "Backup is not for this restaurant.",
      409,
    );
  check(
    [9, 10, 11, 12, 13, schemaVersion].includes(
      Number(
        one<{ user_version: number }>("PRAGMA snap.user_version")?.user_version,
      ),
    ) &&
      one<{ integrity_check: string }>("PRAGMA snap.integrity_check")
        ?.integrity_check === "ok" &&
      !one("PRAGMA snap.foreign_key_check") &&
      one("SELECT id FROM snap.restaurant WHERE id=1"),
    "Incompatible or damaged backup.",
    409,
  );
}
function attach(path: string, action: () => void) {
  run("ATTACH DATABASE ? AS snap", path);
  try {
    tx(action);
  } finally {
    database().exec("DETACH DATABASE snap");
  }
}
function columns(table: string, overrides: Record<string, string>) {
  return all<{ name: string }>("PRAGMA main.table_info(" + table + ")")
    .map(({ name }) => overrides[name] ?? "s." + name)
    .join(",");
}
const random = "lower(hex(randomblob(32)))";
export function create(actor: string, safety = false) {
  const at = Date.now(),
    name =
      "Counterleaf_" +
      new Date(at).toISOString().replaceAll(/[:.]/g, "-") +
      (safety ? "_safety" : "") +
      ".sqlite";
  if (database() instanceof PgStore) {
    const id = name.replace(".sqlite", ".pg");
    return tx(() => {
      run(
        "INSERT INTO backups VALUES(?,?,?,?,?)",
        id,
        "postgres-v14",
        at,
        actor,
        Number(safety),
      );
      for (const table of [...business, "audit", "order_sequence"]) {
        const omit =
          table === "tables"
            ? "-'token'"
            : table === "orders"
              ? "-'token'-'guest'-'request'"
              : "";
        run(
          "INSERT INTO snapshots SELECT ?,?,coalesce(jsonb_agg(to_jsonb(s)" +
            omit +
            "),'[]'::jsonb) FROM " +
            table +
            " s",
          id,
          table,
        );
      }
      audit(actor, "backup.create", "backup", id, null, { safety });
      return id;
    });
  }
  const path = join(folder(), name);
  try {
    directory();
    closeSync(openSync(path, "wx", 0o600));
    const target = new DatabaseSync(path);
    try {
      migrate(target);
      target.exec("DELETE FROM restaurant; DELETE FROM order_sequence");
    } finally {
      target.close();
    }
    // A new schema plus a transactionally consistent allowlist avoids copying credentials even into free pages.
    attach(path, () => {
      if (tenant())
        run("INSERT INTO snap.installation SELECT * FROM main.installation");
      run("INSERT INTO snap.staff SELECT login,'',role FROM main.staff");
      for (const table of [...business, "audit", "order_sequence"]) {
        const select =
          table === "tables"
            ? columns(table, { token: random })
            : table === "orders"
              ? columns(table, {
                  token: random,
                  request: random,
                  guest: "'expired'",
                })
              : "s.*";
        run(
          "INSERT INTO snap." +
            table +
            " SELECT " +
            select +
            " FROM main." +
            table +
            " s",
        );
      }
      validate();
    });
    const hash = checksum(path);
    tx(() => {
      run(
        "INSERT INTO backups VALUES(?,?,?,?,?)",
        name,
        hash,
        at,
        actor,
        Number(safety),
      );
      audit(actor, "backup.create", "backup", name, null, { safety });
    });
    return path;
  } catch (e) {
    audit(actor, "backup.failed", "backup", name);
    if (e instanceof Problem) throw e;
    throw new Problem(
      "Backup failed. Check folder permissions and free space at " + folder(),
      500,
    );
  }
}
export const backups = Router();
backups.get("/backups", (_req, res) =>
  res.json({
    dir: database() instanceof PgStore ? "Neon PostgreSQL" : folder(),
    files: all(
      "SELECT name,created,actor,safety FROM backups ORDER BY created DESC",
    ),
  }),
);
backups.post("/backups", (_req, res) =>
  res.json({ path: create(res.locals.login) }),
);
backups.post(
  "/restore",
  rateLimit({ windowMs: 60000, limit: 6 }),
  async (req, res) => {
    const actor = res.locals.login,
      name = field(req.body.name, 100);
    let safety = "";
    try {
      const saved = one<{ checksum: string }>(
        "SELECT checksum FROM backups WHERE name=?",
        name,
      );
      check(
        saved &&
          (database() instanceof PgStore
            ? saved.checksum === "postgres-v14"
            : /^Counterleaf_[0-9TZ-]+(_safety)?\.sqlite$/.test(name)),
        "Choose a registered backup.",
      );
      check(
        req.body.confirm === "RESTORE " + name,
        "Enter the full confirmation text.",
      );
      await verify(actor, req.body.password);
      check(identity(session(req)) === actor, "Sign in again.", 401);
      if (database() instanceof PgStore) {
        safety = create(actor, true);
        tx(() => {
          const db = database();
          for (const table of ["tables", "orders"])
            db.exec(
              "CREATE TEMP TABLE old_" +
                table +
                " ON COMMIT DROP AS SELECT * FROM " +
                table,
            );
          for (const table of [...business].reverse())
            run("DELETE FROM " + table);
          for (const table of business) {
            const key =
              "replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','')";
            let extra = "";
            if (table === "orders" || table === "tables") {
              const existing =
                " FROM pg_temp.old_" +
                table +
                " WHERE id=(j->>'id')::bigint AND created=(j->>'created')::bigint)";
              extra =
                " || jsonb_build_object('token',coalesce((SELECT token" +
                existing +
                "," +
                key +
                ")";
              if (table === "orders")
                extra +=
                  ",'request',coalesce((SELECT request" +
                  existing +
                  "," +
                  key +
                  "),'guest',coalesce((SELECT guest" +
                  existing +
                  ",'expired')";
              extra += ")";
            }
            check(
              one(
                "SELECT 1 FROM snapshots WHERE name=? AND relation=?",
                name,
                table,
              ),
              "Incomplete snapshot",
            );
            run(
              "INSERT INTO " +
                table +
                " SELECT (jsonb_populate_record(NULL::" +
                table +
                ",j" +
                extra +
                ")).* FROM snapshots CROSS JOIN LATERAL jsonb_array_elements(payload) AS entries(j) WHERE name=? AND relation=?",
              name,
              table,
            );
          }
          audit(actor, "restore.complete", "backup", name, null, { safety });
        });
        schedule();
        resetStreams();
        res.json({ safety });
        return;
      }
      directory();
      const path = join(folder(), name);
      check(
        lstatSync(path).isFile() && checksum(path) === saved.checksum,
        "Backup changed or damaged.",
        409,
      );
      safety = create(actor, true);
      attach(path, () => {
        validate();
        check(
          checksum(path) === saved.checksum,
          "Backup changed during restore.",
          409,
        );
        database().exec(
          "CREATE TEMP TABLE old_tables AS SELECT id,created,token FROM main.tables; CREATE TEMP TABLE old_orders AS SELECT id,created,token,guest,request FROM main.orders;",
        );
        for (const table of [...business].reverse())
          run("DELETE FROM main." + table);
        for (const table of business) {
          if (
            table.startsWith("customer") &&
            one<{ user_version: number }>("PRAGMA snap.user_version")!
              .user_version < 13
          )
            continue;
          if (
            table.startsWith("loyalty_") &&
            one<{ user_version: number }>("PRAGMA snap.user_version")!
              .user_version < 12
          )
            continue;
          if (
            table === "invoice_logos" &&
            one<{ user_version: number }>("PRAGMA snap.user_version")!
              .user_version < 11
          )
            continue;
          const existing = (key: string) =>
            "(SELECT x." +
            key +
            " FROM temp.old_" +
            table +
            " x WHERE x.id=s.id AND x.created=s.created)";
          const select =
            table === "restaurant" &&
            one<{ user_version: number }>("PRAGMA snap.user_version")
              ?.user_version === 9
              ? "s.*,'{}'"
              : table === "tables"
                ? columns(table, {
                    token: "coalesce(" + existing("token") + "," + random + ")",
                  })
                : table === "orders"
                  ? columns(table, {
                      token:
                        "coalesce(" + existing("token") + "," + random + ")",
                      request:
                        "coalesce(" + existing("request") + "," + random + ")",
                      guest:
                        "CASE WHEN " +
                        existing("token") +
                        " IS NULL THEN 'expired' ELSE " +
                        existing("guest") +
                        " END",
                    })
                  : "s.*";
          run(
            "INSERT INTO main." +
              table +
              " SELECT " +
              select +
              " FROM snap." +
              table +
              " s",
          );
        }
        database().exec(
          "DROP TABLE temp.old_tables; DROP TABLE temp.old_orders; UPDATE main.order_sequence SET high=max(high,(SELECT high FROM snap.order_sequence));",
        );
        check(
          !one("PRAGMA main.foreign_key_check") &&
            one<{ integrity_check: string }>("PRAGMA main.integrity_check")
              ?.integrity_check === "ok",
          "Restore verification failed.",
          409,
        );
        audit(actor, "restore.complete", "backup", name, null, { safety });
      });
      schedule();
      resetStreams();
      res.json({ safety });
    } catch (e) {
      audit(
        actor,
        "restore.failed",
        "backup",
        one("SELECT name FROM backups WHERE name=?", name)
          ? name
          : "unregistered",
        null,
        { safety },
      );
      throw new Problem(
        (e instanceof Problem
          ? e.message
          : "Restore failed. Check the backup file and disk space.") +
          (safety ? " Safety copy at " + safety : ""),
        e instanceof Problem ? (e.status === 401 ? 400 : e.status) : 500,
      );
    }
  },
);
