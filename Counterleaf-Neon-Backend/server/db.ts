import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, createHash } from "node:crypto";
export const platformMode = process.env.COUNTERLEAF_PLATFORM === "1";
if (!platformMode && process.env.RENDER === "true")
  throw Error("Use the platform entry point on Render.");
const path = platformMode
  ? ":memory:"
  : process.env.DB_PATH || "data/restaurant.sqlite";
mkdirSync(dirname(path), { recursive: true });
export const db = new DatabaseSync(path);
db.exec(
  "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL",
);
export type Tenant = {
  id: string;
  slug: string;
  zone: string;
  root: string;
  origin: string;
  connection: DatabaseSync | import("./postgres.ts").PgStore;
  enabled: boolean;
  timer?: NodeJS.Timeout;
};
export const scope = new AsyncLocalStorage<Tenant>();
export function tenant() {
  const t = scope.getStore();
  if (platformMode && !t) throw Error("Restaurant context required");
  return t;
}
export function database() {
  const t = tenant();
  if (t && !t.enabled) throw new Problem("Restaurant unavailable.", 403);
  return t?.connection ?? db;
}
export const run = (sql: string, ...args: SQLInputValue[]) =>
  database()
    .prepare(sql)
    .run(...args);
export const one = <T>(sql: string, ...args: SQLInputValue[]) =>
  database()
    .prepare(sql)
    .get(...args) as T | undefined;
export const all = <T>(sql: string, ...args: SQLInputValue[]) =>
  database()
    .prepare(sql)
    .all(...args) as T[];
export function tx<T>(fn: () => T) {
  database().exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    database().exec("COMMIT");
    return result;
  } catch (err) {
    database().exec("ROLLBACK");
    throw err;
  }
}
export const schemaVersion = 14;
export function migrate(connection: DatabaseSync) {
  const version = Number(
    connection.prepare("PRAGMA user_version").get()!.user_version,
  );
  if (version > schemaVersion) throw Error("Unsupported schema version");
  for (let n = version + 1; n <= schemaVersion; n++) {
    connection.exec(
      readFileSync(
        new URL("./" + String(n).padStart(3, "0") + ".sql", import.meta.url),
        "utf8",
      ),
    );
  }
}
if (!platformMode) tx(() => migrate(db));
export const token = () => randomBytes(32).toString("hex");
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export class Problem extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
export function check(ok: unknown, message: string, status = 400): asserts ok {
  if (!ok) throw new Problem(message, status);
}
export function field(value: unknown, max = 80, optional = false) {
  check(
    typeof value === "string" &&
      value.trim().length <= max &&
      (optional || value.trim()),
    "Enter valid text up to " + max + " characters.",
  );
  return value.trim();
}
export function integer(v: unknown, max = 999999999, min = 0) {
  check(
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max,
    "Enter a whole number between " + min + " and " + max + ".",
  );
  return v;
}
export const zone = () =>
  tenant()?.zone || process.env.BUSINESS_TZ || "Asia/Kolkata";
const calendars = new Map<string, Intl.DateTimeFormat>();
export const dayOf = (ms = Date.now()) => {
  const key = zone();
  if (!calendars.has(key))
    calendars.set(
      key,
      new Intl.DateTimeFormat("sv-SE", {
        timeZone: key,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    );
  return calendars.get(key)!.format(ms);
};
export const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-GB", { timeZone: zone() });
