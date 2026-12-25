import test from "node:test";
import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import ExcelJS from "exceljs";
import { generateRequestDetails, generateVAPIDKeys } from "web-push";
import { randomBytes } from "node:crypto";
import { minor, totals } from "../shared/domain.ts";
process.env.DB_PATH = ":memory:";
process.env.SECURE_COOKIE = "false";
const { app } = await import("../server/app.ts");
const { one, run, token, dayOf } = await import("../server/db.ts");
const { pushDelivery, pushReady } = await import("../server/push.ts");
test("integer money, rounding and precision", () => {
  assert.equal(minor("123.07"), 12307);
  assert.throws(() => minor("-1"));
  assert.throws(() => minor("1.0001"));
  assert.deepEqual(totals(1050, { tax: 500, charge: 100 }), {
    subtotal: 1050,
    tax: 53,
    charge: 11,
    total: 1114,
  });
});
test("staff permissions, edits, stock, finalization, bills, payment, close and journal", async (t) => {
  const password = token(),
    salt = token();
  run(
    "INSERT INTO staff(login,hash) VALUES(?,?)",
    "test",
    salt + ":" + scryptSync(password, salt, 64).toString("hex"),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((done) => server.once("listening", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  let cookie = "",
    guestCookie = "";
  async function call(
    path: string,
    data?: unknown,
    status = 200,
    staff = true,
  ) {
    const r = await fetch(base + "/api/" + path, {
      headers: {
        cookie: (staff ? cookie + "; " : "") + guestCookie,
        "Content-Type": "application/json",
      },
      method: data ? "POST" : "GET",
      body: JSON.stringify(data),
    });
    assert.equal(r.status, status, path + " status " + r.status);
    if (path === "login") cookie = r.headers.get("set-cookie")!.split(";")[0];
    if (path.startsWith("visit/") && r.headers.has("set-cookie"))
      guestCookie = r.headers.get("set-cookie")!.split(";")[0];
    if (r.headers.get("content-type")?.includes("json"))
      return (await r.json()) as any;
    return Buffer.from(await r.arrayBuffer());
  }
  await call("staff/orders", undefined, 401);
  await call("watch/staff", undefined, 401);
  await call("push", undefined, 401);
  await call("push", { disable: true }, 401);
  await call("login", { login: "test", password });
  await call("staff/settings", {
    name: "Test",
    base,
    currency: "INR",
    tax: 0,
    charge: 0,
    address: "",
    contact: "",
    methods: "Cash,Card",
  });
  const active = { name: "A", position: 0, active: 1 };
  await call("staff/floors", active);
  await call("staff/tables", { ...active, floor: 1 });
  await call("staff/tables", { ...active, floor: 1 }, 409);
  const menu = "menu/" + (await call("staff/catalog")).tables[0].token;
  const visit = menu.replace("menu/", "visit/");
  await call(menu, undefined, 401);
  await call(menu, {}, 401);
  assert.equal((await call(visit)).guest, null);
  await call(visit, { email: "bad" }, 400);
  await call(visit, { email: "test@example.org" });
  const firstGuest = guestCookie;
  const pushSetup = await call("push");
  assert.deepEqual(Object.keys(pushSetup).sort(), ["enabled", "publicKey"]);
  assert.equal(pushSetup.enabled, false);
  assert.equal((await call("push")).publicKey, pushSetup.publicKey);
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/test-only",
    keys: {
      p256dh: generateVAPIDKeys().publicKey,
      auth: randomBytes(16).toString("base64url"),
    },
  };
  const subscribe = async (endpoint = subscription.endpoint) =>
    (
      await fetch(base + "/api/push", {
        method: "POST",
        headers: {
          cookie: guestCookie,
          origin: base.replace("http:", "https:"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...subscription, endpoint }),
      })
    ).status;
  assert.equal(await subscribe("https://example.invalid/no"), 400);
  assert.equal(await subscribe(), 200);
  assert.equal((await call("push")).enabled, true);
  await call("push", { disable: true });
  assert.equal((await call("push")).enabled, false);
  assert.equal(await subscribe(), 200);
  const deliveries: string[] = [];
  let expired = false;
  t.mock.method(
    pushDelivery,
    "send",
    async (...args: Parameters<typeof pushDelivery.send>) => {
      if (expired)
        throw Object.assign(new Error("Expired"), { statusCode: 410 });
      assert.equal(args[0].endpoint, subscription.endpoint);
      assert.equal(args[2]?.urgency, "high");
      const request = generateRequestDetails(args[0], String(args[1]), args[2]);
      assert.ok(request.body);
      deliveries.push(String(args[1]));
    },
  );
  const login = await call(visit);
  assert.equal(login.guest.email, "test@example.org");
  assert.ok(Math.abs(login.guest.expires - login.now - 36_000_000) < 1000);
  await call(visit, { email: "test@example.org" });
  assert.equal((await call(visit)).guest.expires, login.guest.expires);
  await call("staff/categories", active);
  const dish = {
    ...active,
    description: "",
    price: 1234,
    cost: 400,
    image: "",
    category: 1,
  };
  await call("staff/dishes", dish);
  await call("staff/dishes", { ...dish, name: "B", cost: null });
  assert.equal((await call(menu)).dishes[0].cost, undefined);
  const item = { dish: 1, qty: 1 };
  const order = { request: token(), expected: 1234, items: [item] };
  await call("staff/tables", { ...active, floor: 1, id: 1, active: 0 });
  await call(menu, order, 404);
  await call("staff/tables", { ...active, floor: 1, id: 1 });
  for (const qty of [0, -1, 1.5, "2", 100])
    await call(menu, { ...order, items: [{ ...item, qty }] }, 400);
  await call(menu, { ...order, expected: 0 }, 409);
  const [a, b] = await Promise.all([call(menu, order), call(menu, order)]);
  assert.equal(a.token, b.token);
  const track = "order/" + a.token;
  assert.equal((await call(menu)).history[0].token, a.token);
  guestCookie = "";
  await call(visit, { email: "test@example.org" });
  assert.deepEqual((await call(menu)).history, []);
  assert.equal((await call("push")).enabled, false);
  assert.equal(
    (await fetch(base + "/pickup/1", { headers: { cookie: guestCookie } }))
      .status,
    404,
  );
  await call(track, undefined, 401);
  await call(track, order, 401);
  await call(track, { action: "sendNow" }, 401);
  await call("watch/order/" + a.token, undefined, 401);
  await call("bill/" + a.token, undefined, 401);
  await call(visit, { forget: true });
  guestCookie = firstGuest;
  const jump = await fetch(base + "/pickup/1", {
    headers: { cookie: guestCookie },
    redirect: "manual",
  });
  assert.equal(
    jump.headers.get("location"),
    "/o/" + a.token + "#" + menu.slice(5),
  );
  const first = (await call(track)).order;
  assert.equal(first.deadline - first.created, 60000);
  await call(track, { expected: 2468, items: [item, { dish: 2, qty: 1 }] });
  await call(track, { expected: 3702, items: [{ dish: 1, qty: 3 }] });
  assert.equal((await call(track)).order.deadline, first.deadline);
  assert.deepEqual(await call("staff/orders"), []);
  await call("staff/status", { id: 1, target: "accepted" }, 404);
  await call("bill/" + a.token, undefined, 404);
  const second = await call(menu, {
    ...order,
    items: [{ dish: 2, qty: 1 }],
    request: token(),
  });
  await call("staff/stock", { id: 2, active: 0 });
  await call("order/" + second.token, { action: "sendNow" });
  assert.equal((await call("order/" + second.token)).order.status, "rejected");
  assert.deepEqual(await call("staff/orders"), []);
  await call(
    menu,
    { ...order, items: [{ dish: 2, qty: 1 }], request: token() },
    409,
  );
  run("UPDATE orders SET created=created-61000,deadline=deadline-61000");
  await call(track, order, 409);
  const [sale] = await call("staff/orders");
  assert.equal(sale.total, 3702);
  assert.equal(sale.items[0].qty, 3);
  assert.equal(sale.paid, null);
  assert.equal((await call("order/" + second.token)).order.status, "rejected");
  await call("bill/" + second.token, undefined, 404);
  await call("staff/bill/1", undefined, 401, false);
  await call("staff/pay", { id: 1, method: "Cash" }, 401, false);
  assert.equal(
    (await call("bill/" + a.token, undefined, 200, false))
      .subarray(0, 4)
      .toString(),
    "%PDF",
  );
  await call("staff/status", { id: 1, target: "ready" }, 409);
  await call("staff/pay", { id: 1, method: "Cash", handover: true }, 409);
  assert.equal((await call(track)).order.paid, null);
  const orderChannel = async (key: string) => {
    const res = await fetch(base + "/api/watch/order/" + key, {
      headers: { cookie: guestCookie },
    });
    const reader = res.body!.getReader();
    await reader.read();
    return reader;
  };
  const own = await orderChannel(a.token),
    other = await orderChannel(second.token);
  const unrelated = other.read().then(({ done }) => !done);
  for (const target of ["accepted", "preparing", "ready"]) {
    await call("staff/status", { id: 1, target });
    assert.equal(
      (await call(track)).order.status,
      target === "preparing" ? "accepted" : target,
    );
  }
  await call("staff/status", { id: 1, target: "ready" });
  assert.deepEqual(deliveries, [JSON.stringify({ id: 1 })]);
  expired = true;
  await pushReady(1);
  assert.equal((await call("push")).enabled, false);
  assert.equal(await subscribe(), 200);
  await call("staff/dishes", {
    ...dish,
    id: 1,
    name: "updated",
    price: 9999,
    active: 0,
  });
  assert.match(
    new TextDecoder().decode((await own.read()).value),
    /data: refresh/,
  );
  await own.cancel();
  await other.cancel();
  assert.equal(await unrelated, false);
  assert.equal((await call(track)).order.items[0].name, "A");
  const day = dayOf(first.deadline - 61000);
  const report = () => call("staff/report/" + day);
  const initial = await report();
  run("UPDATE items SET cost=NULL WHERE sale=1");
  assert.equal((await report()).gross, null);
  run("UPDATE items SET cost=400 WHERE sale=1");
  assert.equal(initial.unpaid, 3702);
  assert.equal(initial.net, null);
  assert.equal(initial.gross, 2502);
  await call("staff/pay", { id: 1, method: "Other" }, 400);
  await call("staff/status", { id: 1, target: "completed" }, 409);
  await call(
    "staff/pay",
    { id: 1, method: "Other", confirmMethod: true, handover: true },
    400,
  );
  await call("staff/pay", { id: 1, method: "Cash" });
  const paidBeforeHandover = await report();
  assert.equal(paidBeforeHandover.paid, 3702);
  assert.equal(paidBeforeHandover.unpaid, 0);
  assert.equal(paidBeforeHandover.bills[0].status, "ready");
  assert.equal(paidBeforeHandover.payments.Cash, 3702);
  await call("staff/pay", { id: 1, method: "Cash", handover: true }, 409);
  assert.equal((await call(track)).order.status, "ready");
  await call("staff/pay", { id: 1, method: "Cash" });
  await call("staff/pay", { id: 1, method: "Card" }, 409);
  await call("staff/status", { id: 1, target: "completed" });
  await call("staff/expense", { day, amount: 1000 });
  const end = await report();
  assert.equal(end.net, 1502);
  assert.equal(end.paid, 3702);
  assert.equal(end.count, 1);
  assert.equal(end.products[0].qty, 3);
  await call("staff/close", { day, revision: initial.revision }, 409);
  await call("staff/close", { day, revision: end.revision });
  await call("staff/close", { day, revision: end.revision });
  assert.equal(one<{ n: number }>("SELECT COUNT(*) n FROM closes")?.n, 1);
  await call("staff/expense", { day, amount: 0 }, 409);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await call("staff/export", { day }));
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    ["Daily Summary", "Bills", "Product Sales"],
  );
  assert.equal(wb.worksheets[0].getCell("C2").value, 37.02);
  assert.equal(wb.worksheets[0].getCell("H2").value, 15.02);
  assert.equal(wb.worksheets[1].getCell("J2").value, 37.02);
  assert.equal(wb.worksheets[2].getCell("B2").value, 3);
  await call("staff/export", { day });
  assert.equal((await report()).latest.filename, "Journal_" + day + "_r2.xlsx");
  assert.equal(
    one<{ count: number }>("SELECT COUNT(*) count FROM bills")?.count,
    1,
  );
  run("UPDATE guest_sessions SET expires=?", Date.now() - 1);
  assert.equal((await call(visit)).guest, null);
  await call(menu, undefined, 401);
  await call(track, undefined, 401);
  await call("bill/" + a.token, undefined, 401);
  const { cleanup } = await import("../server/guest.ts");
  cleanup();
  const directory = await call("staff/customers");
  assert.equal(directory.rows[0].email, "test@example.org");
  assert.equal(directory.rows[0].visits, 1);
  const history = await call("staff/customers/" + directory.rows[0].id);
  assert.ok(
    history.entries.length && history.orders.length && history.payments.length,
  );
  const people = new ExcelJS.Workbook();
  await people.xlsx.load(
    await call("staff/customers/export", { filter: 0, query: "TEST@" }),
  );
  assert.equal(people.worksheets[0].getCell("A2").value, "test@example.org");
  assert.equal(one("SELECT guest FROM guest_push"), undefined);
  assert.equal(one("SELECT email FROM guest_sessions"), undefined);
  await call(visit, { email: "test@example.org" });
  assert.deepEqual((await call(menu)).history, []);
  await call(track, undefined, 401);
  assert.equal((await report()).paid, 3702);
  await call("staff/rotate", { id: 1, confirm: true });
  await call(menu, undefined, 404);
  await call("logout", {});
  await call("staff/orders", undefined, 401);
});
