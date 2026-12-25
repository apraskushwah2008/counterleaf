import { workerData, type MessagePort } from "node:worker_threads";
import pg from "pg";

const port: MessagePort = workerData;
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);
let client: pg.Client | undefined;
let current = "";
let transaction = false;
let idle: NodeJS.Timeout | undefined;
function disconnect() {
  const old = client;
  client = undefined;
  current = "";
  void old?.end().catch(() => {});
}
async function connect() {
  const url = new URL(process.env.DATABASE_URL!);
  const local =
    ["localhost", "127.0.0.1"].includes(url.hostname) &&
    !process.env.RENDER_SERVICE_ID &&
    process.env.RENDER !== "true";
  if (!/^postgres(ql)?:$/.test(url.protocol) || /-pooler\./.test(url.hostname))
    throw Error("Use direct PostgreSQL");
  const next = new pg.Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: local ? false : { rejectUnauthorized: true },
    enableChannelBinding: !local,
    connectionTimeoutMillis: 12000,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: 30000,
  });
  next.on("error", () => {
    if (client === next) disconnect();
  });
  next.on("end", () => {
    if (client === next) {
      client = undefined;
      current = "";
    }
  });
  await next.connect();
  client = next;
  return next;
}
port.on("message", async ({ schema, sql, args, signal }) => {
  clearTimeout(idle);
  try {
    if (!client && transaction)
      throw Error("Connection lost during transaction");
    const db = client ?? (await connect());
    if (schema !== current) {
      await db.query('SET search_path TO "' + schema + '"');
      current = schema;
    }
    const r = await db.query(sql, args);
    if (sql === "BEGIN") transaction = true;
    if (sql === "COMMIT" || sql === "ROLLBACK") transaction = false;
    if (sql === "ROLLBACK") current = "";
    port.postMessage({ rows: r.rows ?? [], changes: r.rowCount ?? 0 });
  } catch (e) {
    if (sql === "ROLLBACK" || !transaction) {
      transaction = false;
      disconnect();
    }
    const error = e as { code?: string; message: string };
    port.postMessage({
      error: error.code || "connection",
      diagnostic: process.env.NODE_ENV === "test" ? error.message : undefined,
    });
  } finally {
    if (!transaction) idle = setTimeout(disconnect, 60000);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  }
});
