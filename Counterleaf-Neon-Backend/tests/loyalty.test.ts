import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import ExcelJS from "exceljs";
import { mkdirSync, writeFileSync } from "node:fs";
Object.assign(process.env, {
  DB_PATH: ":memory:",
  BUSINESS_TZ: "Asia/Kolkata",
  SECURE_COOKIE: "true",
  LOYALTY_SECRET: randomBytes(32).toString("hex"),
  RESEND_API_KEY: "test",
  LOYALTY_FROM: "test@example.org",
});
const { app } = await import("../server/app.ts");
const { run, token, one, dayOf } = await import("../server/db.ts");
const { rewardAmount } = await import("../server/loyalty.ts");
const { delivery } = await import("../server/enroll.ts");
test("reward rounds half up at one half paise and uses business midnight", () => {
  assert.deepEqual(
    [0, 4, 5, 14, 15, 1005].map(rewardAmount),
    [0, 0, 1, 1, 2, 101],
  );
  assert.equal(dayOf(Date.parse("2026-01-31T18:29:59Z")), "2026-01-31");
  assert.equal(dayOf(Date.parse("2026-01-31T18:30:00Z")), "2026-02-01");
});
test("verified visits, collisions, release, retries, monthly cycle, invoices and reports", async (t) => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/api/";
  let now = Date.UTC(2026, 0, 1, 8),
    pin = "";
  t.mock.method(Date, "now", () => now);
  t.mock.method(delivery, "send", async (_email: string, code: string) => {
    pin = code;
  });
  function browser() {
    let cookie = "";
    return async (path: string, data?: unknown, status = 200) => {
      const response = await fetch(base + path, {
        headers: { cookie, "Content-Type": "application/json" },
        method: data ? "POST" : "GET",
        body: JSON.stringify(data),
      });
      assert.equal(
        response.status,
        status,
        path + " status " + response.status,
      );
      if (response.headers.has("set-cookie"))
        cookie = response.headers.get("set-cookie")!.split(";")[0];
      return response.headers.get("content-type")?.includes("json")
        ? response.json()
        : Buffer.from(await response.arrayBuffer());
    };
  }
  const staff = browser(),
    pass = token(),
    salt = token(),
    key = token(),
    menu = "menu/" + key,
    loyalty = "loyalty/" + key;
  run(
    "INSERT INTO staff(login,hash) VALUES('boss',?)",
    salt + ":" + scryptSync(pass, salt, 64).toString("hex"),
  );
  run(
    "UPDATE restaurant SET name='Test kitchen',methods='Cash',tax=500,charge=200",
  );
  run("INSERT INTO floors VALUES(1,'Ground',1,1)");
  run("INSERT INTO tables VALUES(1,1,'T1',1,?,?,?,0)", key, now, now);
  run("INSERT INTO categories VALUES(1,'Main',1,1)");
  run(
    "INSERT INTO dishes VALUES(1,1,'Rice','','',1005,200,1,1,?,?, '[]')",
    now,
    now,
  );
  await staff("login", { login: "boss", password: pass });
  run("UPDATE sessions SET expires=?", Date.UTC(2026, 3, 1));
  const visit = async () => {
    const guest = browser();
    await guest("visit/" + key, { email: "member@example.org" });
    assert.equal((await guest(menu)).loyalty.progress, null);
    return guest;
  };
  const enroll = async () => {
    const guest = await visit();
    await guest(loyalty, { action: "send" });
    await guest(loyalty, { action: "verify", code: "000000" }, 400);
    await guest(loyalty, { action: "verify", code: pin });
    return guest;
  };
  const submit = async (guest: ReturnType<typeof browser>) => {
    const { token: access } = await guest(menu, {
      request: token(),
      items: [{ dish: 1, qty: 1 }],
      expected: 1075,
      discount: 900,
      member: "fake",
      reward: true,
    });
    const track = "order/" + access;
    await guest(track, { action: "sendNow" });
    const o = (await guest(track)).order;
    return { id: o.id as number, track, access };
  };
  const ready = async (id: number) => {
    for (const target of ["accepted", "preparing", "ready"])
      await staff("staff/status", { id, target });
  };
  const bill = async (id: number) =>
    (await staff("staff/orders")).find((x: { id: number }) => x.id === id);
  const payment = async (id: number) => ({
    id,
    method: "Cash",
    version: (await bill(id)).paymentVersion,
    handover: true,
    discount: 1000,
  });
  const count = () =>
    one<{ n: number }>("SELECT count(*) n FROM loyalty_visits")!.n;
  const expired = await visit();
  await expired(loyalty, { action: "send" });
  await expired(loyalty, { action: "send" }, 429);
  now += 601000;
  await expired(loyalty, { action: "verify", code: pin }, 409);
  const stranger = await visit();
  const normal = await submit(stranger);
  await ready(normal.id);
  await staff("staff/pay", await payment(normal.id));
  assert.equal(count(), 0);
  for (let i = 1; i <= 12; i++) {
    now = Date.UTC(2026, 0, 2 * i, 8);
    const guest = await enroll();
    let sale = await submit(guest);
    assert.equal(count(), i - 1);
    if (i === 6) {
      const pending = await guest(menu, {
        request: token(),
        items: [{ dish: 1, qty: 1 }],
        expected: 1075,
      });
      run("UPDATE dishes SET active=0");
      await guest("order/" + pending.token, { action: "sendNow" });
      assert.equal(
        (await guest("order/" + pending.token)).order.status,
        "rejected",
      );
      run("UPDATE dishes SET active=1");
      const unpaid = await bill(sale.id);
      assert.equal(unpaid.discount, 101);
      await staff("staff/cancel", {
        id: sale.id,
        reason: "duplicate",
        confirm: true,
        status: "sent",
        version: unpaid.paymentVersion,
      });
      assert.equal(count(), 5);
      const [a, b] = await Promise.all([submit(guest), submit(guest)]);
      const pair = await Promise.all([bill(a.id), bill(b.id)]);
      assert.equal(pair.filter((x) => x.reward).length, 1);
      const winner = pair[0].reward ? a : b,
        other = pair[0].reward ? b : a;
      const stale = await payment(winner.id);
      await staff("staff/checkout", { id: other.id });
      await staff("staff/pay", { ...stale, handover: false }, 409);
      await staff("staff/cancel", {
        id: winner.id,
        reason: "Duplicate",
        confirm: true,
        status: "sent",
        version: (await bill(winner.id)).paymentVersion,
      });
      sale = other;
      await stranger(sale.track, undefined, 401);
      await stranger("bill/" + sale.access, undefined, 401);
      assert.equal(
        (await stranger(menu, undefined, 401)).error.length > 0,
        true,
      );
      const unknown = await visit();
      assert.equal((await unknown(menu)).loyalty.progress, null);
      await unknown(sale.track, undefined, 401);
    }
    const item = await bill(sale.id);
    assert.equal(item.total, i % 6 === 0 ? 967 : 1075);
    assert.equal(item.discount ?? 0, i % 6 === 0 ? 101 : 0);
    if (i === 6) {
      await staff("staff/pay", await payment(sale.id), 409);
      assert.equal((await bill(sale.id)).paid, null);
      assert.equal(count(), 5);
    }
    await ready(sale.id);
    const pay = await payment(sale.id);
    if (i === 6) {
      run(
        "CREATE TEMP TRIGGER fail_visit BEFORE INSERT ON loyalty_visits BEGIN SELECT RAISE(ABORT,'test rollback'); END",
      );
      await staff("staff/pay", pay, 500);
      run("DROP TRIGGER fail_visit");
      assert.equal(count(), 5);
      assert.equal((await bill(sale.id)).paid, null);
      assert.equal((await bill(sale.id)).status, "ready");
    }
    if (i === 12) {
      await staff("staff/pay", { ...pay, handover: false });
      assert.equal(count(), 11);
      await staff("staff/correct", {
        id: sale.id,
        confirm: true,
        reason: "Test reversal",
        reverse: true,
        version: (await bill(sale.id)).paymentVersion,
      });
      assert.equal(count(), 11);
      await staff("staff/pay", await payment(sale.id));
    } else if (i === 1) {
      await staff("staff/pay", { ...pay, handover: false });
      assert.equal(count(), 0);
      await staff("staff/status", { id: sale.id, target: "completed" });
    } else {
      await staff("staff/pay", pay);
      await staff("staff/pay", pay);
    }
    await staff("staff/status", { id: sale.id, target: "completed" });
    assert.equal(count(), i);
    const p = (await guest(menu)).loyalty.progress;
    assert.equal(p.today, true);
    assert.equal(p.count, i);
    if (i === 6) {
      const r = await staff("staff/report/today");
      assert.deepEqual(
        [
          r.subtotal,
          r.discount,
          r.tax,
          r.charge,
          r.sales,
          r.paid,
          r.gross,
          r.products[0].qty,
          r.products[0].amount,
        ],
        [1005, 101, 45, 18, 967, 967, 704, 1, 904],
      );
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(await staff("staff/export", { day: r.day }));
      assert.equal(wb.worksheets[1].getCell("N2").value, 1.01);
      assert.equal(wb.worksheets[0].getCell("C2").value, 9.67);
      mkdirSync("test-results", { recursive: true });
      for (const [who, path, kind] of [
        [guest, "bill/" + sale.access, "guest"],
        [staff, "staff/bill/" + sale.id, "staff"],
      ] as const) {
        const pdf = await who(path);
        assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
        writeFileSync("test-results/reward-" + kind + ".pdf", pdf);
      }
      const extra = await submit(guest);
      assert.equal((await bill(extra.id)).total, 1075);
      await ready(extra.id);
      await staff("staff/pay", await payment(extra.id));
      assert.equal(count(), 6);
    }
  }
  const directory = await staff("staff/customers");
  const regular = directory.rows.find(
    (r: { credits: number }) => r.credits === 12,
  );
  assert.ok(regular.verified);
  assert.equal(regular.savings, 202);
  const range = await staff("staff/range?from=2026-01-01&to=today");
  assert.equal(range.totals.discount, 202);
  const rangeFile = await staff("staff/range-export", {
    from: range.from,
    to: range.to,
    revision: range.revision,
  });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(rangeFile);
  assert.equal(book.worksheets[0].getCell("M26").value, 2.02);
  await staff("staff/close", {
    day: range.to,
    revision: (await staff("staff/report/today")).revision,
  });
  assert.equal((await staff("staff/report/today")).discount, 101);
  now = Date.UTC(2026, 1, 1);
  const feb = await enroll();
  assert.equal((await feb(menu)).loyalty.progress.count, 0);
  const fresh = await submit(feb);
  assert.equal((await bill(fresh.id)).total, 1075);
});
