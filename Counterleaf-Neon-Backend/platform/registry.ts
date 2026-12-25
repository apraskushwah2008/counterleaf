import { business } from "../server/backups.ts";
import { PgStore } from "../server/postgres.ts";
import { postgres, root, origin, adminOrigin } from "./env.ts";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  check,
  field,
  token,
  digest,
  scope,
  migrate,
  tx,
  run,
  one,
  type Tenant,
} from "../server/db.ts";
import { audit } from "../server/audit.ts";
import { resetStreams } from "../server/live.ts";
import { schedule } from "../server/orders.ts";
import { cleanup } from "../server/guest.ts";

export const indexFile = join(root, "registry.sqlite");
function openRegistry() {
  if (postgres) {
    const registry = new PgStore("counterleaf");
    registry.exec("BEGIN");
    try {
      registry.exec("CREATE SCHEMA IF NOT EXISTS counterleaf");
      registry.exec(
        readFileSync(new URL("./postgres.sql", import.meta.url), "utf8"),
      );
      registry.exec("COMMIT");
    } catch (e) {
      registry.exec("ROLLBACK");
      throw e;
    }
    return registry;
  }
  if (
    existsSync(indexFile) &&
    realpathSync(indexFile) !== join(realpathSync(root), "registry.sqlite")
  )
    throw Error("Invalid registry path");
  if (
    !existsSync(indexFile) &&
    process.argv[2] !== "migrate" &&
    process.env.PLATFORM_INIT !== "1"
  )
    throw Error(
      "Missing registry. Verify disk or initialize it with the migration command.",
    );
  const registry = new DatabaseSync(indexFile);
  registry.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON",
  );
  if (Number(registry.prepare("pragma user_version").get()?.user_version) > 1)
    throw Error("Unsupported registry version");
  registry.exec(
    "BEGIN IMMEDIATE;" +
      readFileSync(new URL("./registry.sql", import.meta.url), "utf8") +
      " COMMIT;",
  );
  return registry;
}
export const registry = openRegistry();
type RecordRow = {
  id: string;
  slug: string;
  zone: string;
  status: string;
  name: string;
  contact: string;
};
const tenants = new Map<string, Tenant>();
export function event(actor: string, action: string, id: string | null = null) {
  registry
    .prepare(
      "INSERT INTO platform_audit(restaurant,actor,action,at) VALUES(?,?,?,?)",
    )
    .run(id, actor, action, Date.now());
}
export function get(slug: string) {
  const t = tenants.get(slug);
  check(t, "Restaurant unavailable.", 404);
  return t;
}
const cleaned = new Map<string, number>();
export function active(slug: string) {
  const t = get(slug);
  check(t.enabled, "Restaurant unavailable.", 404);
  if (postgres && Date.now() - (cleaned.get(slug) ?? 0) > 900000) {
    scope.run(t, cleanup);
    cleaned.set(slug, Date.now());
  }
  return t;
}
function open(
  row: RecordRow,
  create = false,
  source?: string,
  currency = "INR",
  register?: () => void,
) {
  const folder = join(root, row.id),
    path = join(folder, "restaurant.sqlite");
  if (!/^[a-f0-9-]{36}$/.test(row.id)) throw Error("Invalid restaurant ID");
  if (!postgres) {
    if (create) mkdirSync(folder, { mode: 0o700 });
    if (!create && !existsSync(path))
      throw Error("Restaurant database missing");
    if (
      realpathSync(folder) !== join(realpathSync(root), row.id) ||
      (existsSync(path) &&
        realpathSync(path) !== join(realpathSync(folder), "restaurant.sqlite"))
    )
      throw Error("Invalid tenant path");
  }
  if (source) {
    const input = new DatabaseSync(resolve(source), { readOnly: true });
    try {
      check(
        input.prepare("pragma integrity_check").get()?.integrity_check ===
          "ok" && !input.prepare("pragma foreign_key_check").get(),
        "Invalid source database",
      );
      check(
        !input
          .prepare(
            "SELECT 1 FROM orders WHERE status IN ('submitted','sent','accepted','preparing','ready')",
          )
          .get(),
        "Finish open orders before importing.",
      );
      if (!postgres) input.prepare("VACUUM INTO ?").run(path);
    } finally {
      input.close();
    }
  }
  const connection = postgres
    ? new PgStore("tenant_" + row.id.replaceAll("-", ""))
    : new DatabaseSync(path);
  const t: Tenant = {
    id: row.id,
    slug: row.slug,
    zone: row.zone,
    root: folder,
    origin,
    connection,
    enabled: true,
  };
  try {
    if (!postgres)
      connection.exec(
        "PRAGMA busy_timeout=5000;PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL",
      );
    scope.run(t, () =>
      tx(() => {
        if (connection instanceof PgStore) {
          if (create) {
            connection.exec("CREATE SCHEMA " + connection.schema);
            connection.exec(
              readFileSync(
                new URL("../server/postgres.sql", import.meta.url),
                "utf8",
              ),
            );
            if (source) importRows(connection, source);
          }
          check(
            one<{ version: number }>("SELECT version FROM schema_version")
              ?.version === 14,
            "Unsupported tenant schema",
          );
        } else migrate(connection);
        connection.exec(
          "CREATE TABLE IF NOT EXISTS admin_profiles(login TEXT PRIMARY KEY REFERENCES staff(login) ON DELETE CASCADE, name TEXT NOT NULL, email TEXT NOT NULL)",
        );
        if (create) {
          check(
            !one("SELECT 1 FROM installation"),
            "Already linked to a restaurant",
          );
          run("INSERT INTO installation VALUES(1,?)", row.id);
          if (source) {
            for (const table of [
              "sessions",
              "guest_sessions",
              "loyalty_codes",
              "backups",
              "setup_invite",
            ])
              run("DELETE FROM " + table);
            check(
              one("SELECT 1 FROM staff WHERE role='owner'"),
              "Source must have an owner",
            );
          } else
            run(
              "UPDATE restaurant SET name=?,contact=?,currency=? WHERE id=1",
              row.name,
              row.contact,
              currency,
            );
        }
        check(
          one("SELECT 1 FROM installation WHERE restaurantId=?", row.id),
          "Restaurant identity mismatch",
        );
        register?.();
      }),
    );
    t.enabled = row.status === "active";
    return t;
  } catch (e) {
    connection.close();
    throw e;
  }
}
export function load() {
  for (const row of registry
    .prepare("SELECT * FROM restaurants")
    .all() as RecordRow[]) {
    if (!tenants.has(row.slug)) tenants.set(row.slug, open(row));
  }
}
export function startJobs() {
  for (const t of tenants.values())
    if (t.enabled)
      scope.run(t, () => {
        cleanup();
        schedule();
      });
  if (postgres) return;
  setInterval(() => {
    for (const t of tenants.values()) if (t.enabled) scope.run(t, cleanup);
  }, 60000).unref();
}
export function createRestaurant(
  actor: string,
  b: Record<string, unknown>,
  source?: string,
) {
  const slug = field(b.slug, 50).toLowerCase(),
    zone = field(b.zone, 64);
  check(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug),
    "Use letters, numbers and single hyphens.",
  );
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    check(false, "Invalid timezone.");
  }
  const row = {
    id: randomUUID(),
    slug,
    zone,
    status: "active",
    name: field(b.name),
    contact: field(b.contact, 120, true),
  };
  check(
    !registry.prepare("SELECT 1 FROM restaurants WHERE slug=?").get(slug),
    "Slug already reserved.",
    409,
  );
  const currency = field(b.currency ?? "INR", 3).toUpperCase();
  check(
    Intl.supportedValuesOf("currency").includes(currency) &&
      new Intl.NumberFormat("en", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits === 2,
    "Choose a currency using two decimal places.",
  );
  function register() {
    registry
      .prepare("INSERT INTO restaurants VALUES(?,?,?,?,?,?,?)")
      .run(row.id, slug, row.name, row.contact, zone, row.status, Date.now());
    event(actor, source ? "restaurant.import" : "restaurant.create", row.id);
    event(actor, "restaurant.activate", row.id);
  }
  const t = open(row, true, source, currency, postgres ? register : undefined);
  if (!postgres) {
    registry.exec("BEGIN IMMEDIATE");
    try {
      register();
      registry.exec("COMMIT");
    } catch (e) {
      registry.exec("ROLLBACK");
      t.connection.close();
      throw e;
    }
  }
  tenants.set(slug, t);
  return t;
}
export function setStatus(actor: string, t: Tenant, enabled: boolean) {
  if (t.enabled === enabled) return;
  if (!enabled)
    scope.run(t, () => {
      tx(() => {
        for (const table of [
          "sessions",
          "guest_sessions",
          "loyalty_codes",
          "setup_invite",
        ])
          run("DELETE FROM " + table);
      });
      resetStreams();
      clearTimeout(t.timer);
    });
  registry.exec("BEGIN IMMEDIATE");
  try {
    registry
      .prepare("UPDATE restaurants SET status=? WHERE id=?")
      .run(enabled ? "active" : "suspended", t.id);
    event(
      actor,
      enabled ? "restaurant.reactivate" : "restaurant.suspend",
      t.id,
    );
    registry.exec("COMMIT");
  } catch (e) {
    registry.exec("ROLLBACK");
    throw e;
  }
  t.enabled = enabled;
  if (enabled) scope.run(t, schedule);
}
export function listing() {
  return (
    registry
      .prepare(
        "SELECT slug,name,contact,status,zone FROM restaurants ORDER BY name",
      )
      .all() as RecordRow[]
  ).map((r) => {
    const c = get(r.slug).connection;
    const owners = c
      .prepare(
        "SELECT s.login,p.name,p.email FROM staff s LEFT JOIN admin_profiles p ON s.login=p.login WHERE s.role='owner' ORDER BY s.login",
      )
      .all();
    return {
      ...r,
      accounts: c.prepare("SELECT count(*) n FROM staff").get()?.n,
      owner: owners.length > 0,
      owners,
      staffUrl: origin + "/r/" + r.slug,
      invite:
        c.prepare("SELECT delivery,expires FROM setup_invite").get() ?? null,
    };
  });
}
const derive = promisify(scrypt);
export async function passwordHash(password: unknown) {
  check(
    typeof password === "string" &&
      password.length >= 12 &&
      password.length <= 256,
    "Use 12 to 256 characters.",
  );
  const salt = token();
  return (
    salt + ":" + ((await derive(password, salt, 64)) as Buffer).toString("hex")
  );
}
export async function verifyOperator(login: string, password: unknown) {
  const row = registry
    .prepare("SELECT hash FROM operators WHERE login=?")
    .get(login);
  const [salt, hash] = String(
    row?.hash || token() + ":" + "0".repeat(128),
  ).split(":");
  const value = (await derive(
    typeof password === "string" && password.length <= 256 ? password : "",
    salt,
    64,
  )) as Buffer;
  check(
    row && timingSafeEqual(value, Buffer.from(hash, "hex")),
    "Invalid credentials.",
    401,
  );
}
export const mail = {
  async send(email: string, link: string) {
    const result = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      redirect: "error",
      headers: {
        Authorization: "Bearer " + process.env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.INVITE_FROM,
        to: [email],
        subject: "Set up your Counterleaf restaurant",
        text:
          "Choose your password within 24 hours. Use this link once: " + link,
      }),
    });
    await result.body?.cancel();
    check(result.ok, "Invitation delivery failed.", 502);
  },
};
export async function invite(actor: string, t: Tenant, email: string) {
  check(
    /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email) &&
      email.length <= 254,
    "Enter a valid address.",
  );
  const code = token(),
    proof = digest(code),
    online = !!(process.env.RESEND_API_KEY && process.env.INVITE_FROM);
  const mode = online ? "sending" : "cli";
  scope.run(t, () =>
    tx(() => {
      check(
        !one("SELECT 1 FROM staff WHERE role='owner'"),
        "Owner already configured.",
        409,
      );
      run(
        "INSERT INTO setup_invite VALUES(1,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET email=excluded.email,proof=excluded.proof,expires=excluded.expires,delivery=excluded.delivery",
        email,
        proof,
        Date.now() + 86400000,
        mode,
      );
      audit(actor, "admin.invite", "staff", "first");
    }),
  );
  event(actor, "admin.invite", t.id);
  if (!online) return "cli";
  try {
    await mail.send(email, adminOrigin + "/activate#" + t.slug + "/" + code);
    scope.run(t, () =>
      check(
        run("UPDATE setup_invite SET delivery='sent' WHERE proof=?", proof)
          .changes,
        "Invitation replaced.",
        409,
      ),
    );
    event(actor, "admin.sent", t.id);
    return "sent";
  } catch {
    if (t.enabled)
      scope.run(t, () => run("DELETE FROM setup_invite WHERE proof=?", proof));
    event(actor, "admin.delivery_failed", t.id);
    check(false, "Delivery failed. Reissue the invitation.", 502);
  }
}
export async function accept(
  t: Tenant,
  login: string,
  password: unknown,
  code?: string,
) {
  check(
    /^[a-zA-Z0-9._@+-]{1,64}$/.test(login),
    "Use a short username without spaces.",
  );
  const hash = await passwordHash(password);
  scope.run(t, () =>
    tx(() => {
      const consumed =
        code === undefined
          ? run(
              "DELETE FROM setup_invite WHERE delivery='cli' AND expires>?",
              Date.now(),
            )
          : run(
              "DELETE FROM setup_invite WHERE delivery='sent' AND expires>? AND proof=?",
              Date.now(),
              digest(code),
            );
      check(
        consumed.changes && !one("SELECT 1 FROM staff WHERE role='owner'"),
        "Invitation unavailable.",
        400,
      );
      run(
        "INSERT INTO staff(login,hash,role) VALUES(?,?,'owner')",
        login,
        hash,
      );
      audit(login, "account.create", "staff", login, null, { role: "owner" });
    }),
  );
  event(login, "admin.accept", t.id);
}

function importRows(target: PgStore, source: string) {
  const input = new DatabaseSync(resolve(source), { readOnly: true });
  try {
    input.exec("BEGIN");
    const v = Number(input.prepare("PRAGMA user_version").get()?.user_version);
    check(v === 13 || v === 14, "Import requires a local v13 or v14 database.");
    check(
      v === 13 || !input.prepare("SELECT 1 FROM installation").get(),
      "Already linked to a restaurant",
    );
    check(
      !input
        .prepare(
          "SELECT 1 FROM orders WHERE status IN ('submitted','sent','accepted','preparing','ready')",
        )
        .get(),
      "Finish open orders first.",
    );
    target.exec("DELETE FROM restaurant; DELETE FROM order_sequence");
    for (const table of ["staff", ...business, "audit", "order_sequence"]) {
      const columns = target
        .query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position",
          [table],
        )
        .rows.map((r) => '"' + r.column_name + '"')
        .join(",");
      check(columns, "Missing destination columns");
      for (const row of input
        .prepare("SELECT " + columns + " FROM " + table)
        .iterate()) {
        const values = Object.values(row);
        target.query(
          "INSERT INTO " +
            table +
            " (" +
            columns +
            ") VALUES (" +
            values.map((_, i) => "$" + (i + 1)).join(",") +
            ")",
          values,
        );
      }
      if (
        [
          "floors",
          "tables",
          "categories",
          "dishes",
          "orders",
          "customers",
          "customer_entries",
          "exports",
          "audit",
        ].includes(table)
      )
        target.exec(
          "SELECT setval(pg_get_serial_sequence('" +
            table +
            "','id'),coalesce(max(id),0)+1,false) FROM " +
            table,
        );
    }
  } finally {
    input.close();
  }
}
