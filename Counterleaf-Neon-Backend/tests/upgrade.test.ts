import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, appendFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scryptSync } from "node:crypto";
const root = mkdtempSync(join(tmpdir(), "counterleaf-"));
process.env.DB_PATH = join(root, "test.sqlite");
process.env.BACKUP_DIR = join(root, "copies");
process.env.SECURE_COOKIE = "false";
const { app } = await import("../server/app.ts");
const { db, run, token, dayOf, one } = await import("../server/db.ts");
test("role boundaries, correction ledger, void, safe restore and reconciliation", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const pass = token(),
    salt = token(),
    hash = salt + ":" + scryptSync(pass, salt, 64).toString("hex");
  run("INSERT INTO staff(login,hash) VALUES('boss',?)", hash);
  function client() {
    let cookie = "";
    return async (path: string, data?: unknown, status = 200) => {
      const r = await fetch("http://127.0.0.1:" + port + "/api/" + path, {
        headers: { cookie, "Content-Type": "application/json" },
        method: data ? "POST" : "GET",
        body: JSON.stringify(data),
      });
      if (r.headers.has("set-cookie"))
        cookie = r.headers.get("set-cookie")!.split(";")[0];
      const body = await r.json();
      assert.equal(r.status, status, path + " " + body?.error);
      return body;
    };
  }
  const owner = client(),
    cash = client(),
    cook = client(),
    guest = client();
  await owner("login", { login: "boss", password: pass });
  for (const [role, call] of [
    ["kitchen", cook],
    ["cashier", cash],
  ] as const) {
    await owner("staff/accounts", {
      create: true,
      login: role,
      password: pass,
      role,
    });
    await call("login", { login: role, password: pass });
    for (const action of [
      "settings",
      "dishes",
      "close",
      "correct",
      "expense",
      "restore",
      "accounts",
      "backups",
      "customers/export",
    ])
      await call("staff/" + action, {}, 403);
    for (const action of [
      "report/today",
      "audit",
      "accounts",
      "backups",
      "qr/1",
      "customers",
      "customers/1",
    ])
      await call("staff/" + action, undefined, 403);
  }
  await guest("staff/audit", undefined, 401);
  await cook("staff/status", { target: " completed " }, 403);
  await cook("staff/pay", {}, 403);
  await cook("staff/bill/1", undefined, 403);
  await cook("staff/status", { target: "completed" }, 403);
  await owner("staff/settings", {
    name: "Test",
    delayMinutes: 12,
    currency: "INR",
    charge: 0,
    tax: 500,
    methods: "Cash,Card",
    address: "",
    contact: "",
    base: "",
  });
  const active = { active: 1, name: "Test", position: 0 };
  await owner("staff/floors", active);
  await owner("staff/tables", { ...active, floor: 1 });
  const key = (await owner("staff/catalog")).tables[0].token;
  await guest("visit/" + key, { email: "test@example.org" });
  await guest("loyalty/" + key, { action: "send" }, 503);
  await owner("staff/categories", active);
  await owner("staff/dishes", {
    ...active,
    category: 1,
    price: 1000,
    cost: 200,
    description: "",
    image: "",
  });
  const order = async () => {
    const { token: key2 } = await guest("menu/" + key, {
      request: token(),
      items: [{ dish: 1, qty: 1 }],
      expected: 1050,
    });
    const pending = await owner("staff/report/today");
    assert.equal(pending.editing, 1);
    await owner(
      "staff/close",
      { day: pending.day, revision: pending.revision },
      409,
    );
    await guest("order/" + key2, { action: "sendNow" });
    return "order/" + key2;
  };
  const a = await order(),
    b = await order();
  assert.equal((await cook("staff/orders"))[0].delayMinutes, 12);
  assert.equal((await cook("staff/orders"))[0].receipt, undefined);
  const cancel = {
    id: 1,
    status: "sent",
    version: 0,
    confirm: true,
    reason: "Duplicate",
  };
  await cash("staff/cancel", { ...cancel, reason: " " }, 400);
  await cash("staff/cancel", cancel);
  await owner("staff/pay", { id: 1, method: "Cash" }, 409);
  await cook("staff/status", { id: 1, target: "accepted" }, 409);
  const cancelled = (await guest(a)).order;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancellation, undefined);
  const pay = { id: 2, method: "Cash" };
  await cash("staff/pay", pay);
  await cash("staff/pay", pay);
  await owner("staff/cancel", { ...cancel, id: 2, version: 1 }, 409);
  const correction = {
    id: 2,
    method: "Card",
    confirm: true,
    version: 1,
    reason: "wrong tender",
  };
  await owner("staff/correct", { ...correction, reason: "" }, 400);
  db.exec(
    "CREATE TEMP TRIGGER block_correction BEFORE INSERT ON main.audit WHEN NEW.action='payment.correct' BEGIN SELECT RAISE(ABORT,'simulate log failure');END",
  );
  await owner("staff/correct", correction, 500);
  assert.equal((await guest(b)).order.method, "Cash");
  db.exec("DROP TRIGGER block_correction");
  await owner("staff/correct", correction);
  await owner("staff/correct", correction, 409);
  assert.equal((await owner("staff/report/today")).payments.Card, 1050);
  await owner("staff/correct", { ...correction, version: 2, reverse: true });
  await cash("staff/pay", pay, 409);
  const r = await owner("staff/report/today");
  assert.deepEqual(
    [r.sales, r.paid, r.unpaid, r.voidTotal, r.gross, r.net, r.products[0].qty],
    [1050, 0, 1050, 1050, 800, null, 1],
  );
  await cash("staff/pay", { ...pay, version: 3 });
  const audit = await owner("staff/audit");
  assert.ok(
    audit.rows.some(
      (e: { action: string; previous: string }) =>
        e.action === "payment.correct" &&
        JSON.parse(e.previous).method === "Cash",
    ),
  );
  for (const secret of [pass, hash, key])
    assert.ok(!JSON.stringify(audit).includes(secret));
  const saved = await owner("staff/backups", {});
  for (const secret of [pass, hash, key, a.slice(6)])
    assert.ok(!readFileSync(saved.path).includes(secret));
  const name = (await owner("staff/backups")).files[0].name;
  const restore = { name, confirm: "RESTORE " + name, password: pass };
  await owner("staff/restore", { ...restore, name: "../db" }, 400);
  await owner("staff/restore", { ...restore, confirm: "" }, 400);
  await owner("staff/expense", { day: dayOf(), amount: 123 });
  db.exec(
    "CREATE TEMP TRIGGER block_restore BEFORE INSERT ON main.orders BEGIN SELECT RAISE(ABORT,'simulate insert failure');END",
  );
  await owner("staff/restore", restore, 500);
  assert.equal((await owner("staff/report/today")).expense, 123);
  assert.equal((await guest(b)).order.method, "Cash");
  db.exec("DROP TRIGGER block_restore");
  const restored = await owner("staff/restore", restore);
  assert.ok(readFileSync(restored.safety).length > 0);
  assert.equal((await owner("staff/report/today")).expense, null);
  assert.equal((await guest(b)).order.method, "Cash");
  appendFileSync(saved.path, "invalid");
  await owner("staff/expense", { day: dayOf(), amount: 200 });
  await owner("staff/restore", restore, 409);
  assert.equal((await owner("staff/report/today")).net, 600);
  const summary = await owner("staff/range?from=today&to=today");
  assert.deepEqual(summary.totals, {
    subtotal: 1000,
    discount: 0,
    tax: 50,
    charge: 0,
    count: 1,
    sales: 1050,
    paid: 1050,
    unpaid: 0,
    voidTotal: 1050,
    voidCount: 1,
    expense: 200,
    gross: 800,
    net: 600,
  });
  assert.equal(
    summary.hours.reduce((a: number, b: number) => a + b),
    1,
  );
  const { rangeWorkbook } = await import("../server/journal.ts");
  const ExcelJS = (await import("exceljs")).default;
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await rangeWorkbook(summary));
  assert.equal(book.worksheets[0].getCell("C2").value, 10.5);
  assert.equal(book.worksheets[2].getCell("C2").value, 10);
  const yesterday = new Date(Date.parse(dayOf()) - 86400000)
    .toISOString()
    .slice(0, 10);
  const span = await owner("staff/range?from=" + yesterday + "&to=today");
  assert.equal(span.days.length, 2);
  assert.equal(span.totals.net, null);
  await owner(
    "staff/range-export",
    { from: yesterday, to: "today", revision: summary.revision },
    409,
  );
  await owner("staff/pause", { id: 1, paused: 1 });
  assert.equal((await guest("menu/" + key)).paused, 1);
  await guest("menu/" + key, { request: token() }, 409);
  assert.equal((await guest(b)).order.method, "Cash");
  await owner("staff/pause", { id: 1, paused: 0 });
  const option = { name: "Large", group: "Size", price: 500, cost: 100 };
  const dish = {
    ...active,
    category: 1,
    id: 1,
    price: 1000,
    cost: 200,
    description: "",
    image: "",
    options: [option],
  };
  await owner("staff/dishes", dish);
  const special = {
    request: token(),
    items: [
      { dish: 1, qty: 2, choices: [{ ...option, price: 0 }], itemNote: "Dry" },
    ],
    expected: 3150,
  };
  await guest("menu/" + key, { ...special, expected: 2100 }, 409);
  const item = (await guest("menu/" + key, special)).token;
  await guest("order/" + item, { action: "sendNow" });
  await owner("staff/dishes", { ...dish, options: [] });
  const line = (await guest("order/" + item)).order.items[0];
  assert.equal(line.choices[0].price, 500);
  assert.equal(line.choices[0].cost, undefined);
  assert.equal(line.itemNote, "Dry");
  assert.equal((await owner("staff/report/today")).gross, 3200);
  assert.equal(one("PRAGMA foreign_key_check"), undefined);
});
