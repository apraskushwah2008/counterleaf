import {
  Worker,
  MessageChannel,
  receiveMessageOnPort,
} from "node:worker_threads";
import type { SQLInputValue } from "node:sqlite";

// Keep existing synchronous transaction callbacks on one direct session.
function bridge() {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL("./pg-worker.ts", import.meta.url), {
    execArgv: [],
    workerData: port2,
    transferList: [port2],
  });
  worker.unref();
  port1.unref();
  return { worker, port1 };
}
let session: ReturnType<typeof bridge> | undefined;
let failed = false;
function statement(sql: string) {
  if (/^INSERT OR IGNORE INTO/i.test(sql))
    sql = sql.replace(" OR IGNORE", "") + " ON CONFLICT DO NOTHING";
  if (/^INSERT INTO (orders|categories|floors|tables|dishes)\b/i.test(sql))
    sql += " RETURNING id";
  let i = 0;
  return sql
    .replace(
      /json_each\((\w+\.\w+)\) (\w)/g,
      "jsonb_array_elements($1::jsonb) AS $2(value)",
    )
    .replace(/json_extract\(([\w.]+),'\$\.method'\)/g, "($1::jsonb->>'method')")
    .replace(/group_concat\(/g, "string_agg(")
    .replace(/\b(WHERE|AND|NOT) ((?:\w+\.)?active)\b(?!\s*=)/g, "$1 $2=1")
    .replace(/'(?:''|[^'])*'|"[^"]*"|\b[a-z]\w*[A-Z]\w*\b|\?/g, (x) =>
      x === "?" ? "$" + ++i : /^[a-z]/.test(x) ? '"' + x + '"' : x,
    );
}
export class PgStore {
  schema: string;
  constructor(schema: string) {
    if (!/^(counterleaf|tenant_[a-f0-9]{32})$/.test(schema))
      throw Error("Invalid schema");
    this.schema = schema;
  }
  query(sql: string, args: SQLInputValue[] = []) {
    if (failed) throw Error("Database worker unavailable");
    const { worker, port1 } = (session ??= bridge());
    const signal = new Int32Array(new SharedArrayBuffer(4));
    port1.postMessage({ schema: this.schema, sql, args, signal });
    if (Atomics.wait(signal, 0, 0, 32000) === "timed-out") {
      failed = true;
      void worker.terminate();
      setImmediate(() => process.exit(1));
      throw Error("PostgreSQL timed out");
    }
    const r = receiveMessageOnPort(port1)!.message;
    if (r.error) {
      if (r.diagnostic) console.error(r.diagnostic, sql);
      if (r.error === "23505") throw Error("UNIQUE constraint");
      console.error("PostgreSQL error", r.error);
      throw Error(
        "Database request failed (" +
          r.error +
          "). Check DATABASE_URL and use a direct connection.",
      );
    }
    return r as {
      rows: Record<string, import("node:sqlite").SQLOutputValue>[];
      changes: number;
    };
  }
  exec(sql: string) {
    this.query(sql === "BEGIN IMMEDIATE" ? "BEGIN" : sql);
  }
  prepare(sql: string) {
    const text = statement(sql);
    const query = (...args: SQLInputValue[]) => this.query(text, args);
    return {
      get: (...args: SQLInputValue[]) => query(...args).rows[0],
      all: (...args: SQLInputValue[]) => query(...args).rows,
      run: (...args: SQLInputValue[]) => {
        const r = query(...args);
        return {
          changes: r.changes,
          lastInsertRowid: Number(r.rows[0]?.id ?? 0),
        };
      },
    };
  }
  close() {
    /* Shared connection closes automatically after idle. */
  }
}
