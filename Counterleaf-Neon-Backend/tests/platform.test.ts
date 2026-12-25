import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import sharp from "sharp";
import jsQR from "jsqr";
test("two restaurant isolation, onboarding, tickets, scoped SSE, suspension and persistence", async (t) => {
  if (process.env.COUNTERLEAF_TEST_DATABASE_URL) {
    const testUrl = new URL(process.env.COUNTERLEAF_TEST_DATABASE_URL);
    assert.ok(
      ["localhost", "127.0.0.1"].includes(testUrl.hostname) &&
        testUrl.pathname.startsWith("/test"),
      "Use a disposable local database named test...",
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "counterleaf-platform-"));
  const origin = "https://thekriyeta.online",
    admin = "https://operator.example";
  Object.assign(process.env, {
    DATABASE_URL: process.env.COUNTERLEAF_TEST_DATABASE_URL || "",
    PLATFORM_DATA: dir,
    PLATFORM_INIT: "1",
    FRONTEND_ORIGIN: origin,
    PLATFORM_ORIGIN: admin,
    SECURE_COOKIE: "false",
    NODE_ENV: "test",
    RESEND_API_KEY: "",
    INVITE_FROM: "",
  });
  const { gateway } = await import("../platform/http.ts");
  const { registry, active, accept, passwordHash, mail } =
    await import("../platform/registry.ts");
  const { scope, token } = await import("../server/db.ts");
  const { finalize } = await import("../server/orders.ts");
  const server = gateway.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    registry.close();
    for (const slug of ["alpha", "beta"]) {
      try {
        active(slug).connection.close();
      } catch {
        /* creation failed */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const secret = randomUUID();
  registry
    .prepare("INSERT INTO operators VALUES(?,?)")
    .run("operator", await passwordHash(secret));
  function browser() {
    const cookies = new Map<string, string>();
    async function raw(path: string, body?: object, signal?: AbortSignal) {
      const res = await fetch(base + path, {
        method: body ? "POST" : "GET",
        headers: {
          Origin: path.startsWith("/r/") ? origin : admin,
          "Content-Type": "application/json",
          Cookie: [...cookies.values()].join("; "),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      });
      for (const value of res.headers.getSetCookie())
        cookies.set(value.split("=")[0], value.split(";")[0]);
      return res;
    }
    async function call(path: string, body?: object, status = 200) {
      const res = await raw(path, body);
      if (res.status !== status)
        assert.fail(
          path.split("/").slice(0, 5).join("/") +
            " " +
            res.status +
            " " +
            (await res.text()).slice(0, 90),
        );
      return res.json();
    }
    return { raw, call };
  }
  const operator = browser(),
    a = browser(),
    b = browser(),
    g = browser(),
    h = browser(),
    other = browser();
  const p = "/platform/restaurants",
    A = "/r/alpha/api/",
    B = "/r/beta/api/";
  await operator.call(p, undefined, 401);
  await operator.call("/platform/login", {
    login: "operator",
    password: secret,
  });
  const login = { login: "owner", password: randomUUID() };
  for (const slug of ["alpha", "beta"]) {
    const data = {
      slug,
      zone: slug === "alpha" ? "Asia/Kolkata" : "America/New_York",
      name: slug,
      contact: "",
    };
    await operator.call(p, data, 201);
    await operator.call(p, data, 409);
    const email = slug + "@example.org";
    if (slug === "alpha") {
      assert.equal(
        (await operator.call(p + "/" + slug + "/invite", { email })).delivery,
        "cli",
      );
      await accept(active(slug), login.login, login.password);
    } else {
      process.env.RESEND_API_KEY = "mock";
      process.env.INVITE_FROM = "test@example.org";
      let code = "";
      t.mock.method(mail, "send", async (_email: string, link: string) => {
        code = link.split("/").pop()!;
      });
      const result = await operator.call(p + "/" + slug + "/invite", { email });
      assert.deepEqual(result, { delivery: "sent" });
      await operator.call("/platform/accept", { slug, code, ...login });
      await operator.call("/platform/accept", { slug, code, ...login }, 400);
    }
  }
  await Promise.all([a.call(A + "login", login), b.call(B + "login", login)]);
  await a.call(B + "staff/catalog", undefined, 401);
  await a.call(B + "staff/settings", { restaurantId: "alpha" }, 401);
  await a.call(p, undefined, 401);
  await operator.call(A + "staff/catalog", undefined, 401);
  const keys: string[][] = [];
  for (const [staff, url] of [
    [a, A],
    [b, B],
  ] as const) {
    const group = { active: 1, name: "Garden", position: 0 };
    await staff.call(url + "staff/floors", group);
    for (const n of [1, 5])
      await staff.call(url + "staff/tables", {
        ...group,
        floor: 1,
        name: "Table " + n,
      });
    await staff.call(url + "staff/categories", group);
    await staff.call(url + "staff/dishes", {
      ...group,
      name: url === A ? "Dal" : "Soup",
      category: 1,
      description: "",
      image: "",
      price: 1000,
      cost: 500,
    });
    const catalog = await staff.call(url + "staff/catalog");
    keys.push(catalog.tables.map((row: { token: string }) => row.token));
  }
  const [[k1, k5], [kB]] = keys;
  const qr = await sharp(
    Buffer.from(await (await a.raw(A + "staff/qr/1")).arrayBuffer()),
  )
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.equal(
    (jsQR as unknown as typeof jsQR.default)(
      new Uint8ClampedArray(qr.data),
      qr.info.width,
      qr.info.height,
    )?.data,
    origin + "/r/alpha/t/" + k1,
  );
  await g.call(B + "visit/" + k1, undefined, 404);
  await g.call(A + "visit/" + token(), undefined, 404);
  const email = { email: "test@example.org" };
  await Promise.all([
    g.call(A + "visit/" + k1, email),
    h.call(A + "visit/" + k5, email),
    other.call(A + "visit/" + k1, email),
  ]);
  await g.call(A + "staff/orders", undefined, 401);
  await g.call(p, undefined, 401);
  await g.call(A + "visit/" + k5, undefined, 404);
  await g.call(A + "menu/" + k5, undefined, 404);
  await g.call(B + "menu/" + kB, undefined, 401);
  const order = {
    request: token(),
    items: [{ dish: 1, qty: 1 }],
    expected: 1000,
  };
  await g.call(A + "menu/" + k1, { ...order, tableId: 2 }, 400);
  const [first, second] = await Promise.all([
    g.call(A + "menu/" + k1, order),
    h.call(A + "menu/" + k5, order),
  ]);
  assert.equal((await g.call(A + "menu/" + k1, order)).token, first.token);
  assert.notEqual(first.token, second.token);
  const track = "order/" + first.token;
  for (const client of [other, h]) {
    await client.call(A + track, undefined, 401);
    await client.call(A + track, order, 401);
    await client.call(A + "watch/" + track, undefined, 401);
  }
  assert.equal((await other.call(A + "menu/" + k1)).history.length, 0);
  await g.call(B + track, undefined, 404);
  await g.call(A + track, { action: "sendNow" }, 409);
  await g.call(A + track, { ...order, notes: "hot" });
  const sale = (await g.call(A + track)).order;
  assert.equal(sale.deadline - sale.created, 60000);
  assert.deepEqual(await a.call(A + "staff/orders"), []);
  const abort = new AbortController();
  async function stream(client: ReturnType<typeof browser>, path: string) {
    const r = await client.raw(path, undefined, abort.signal);
    assert.equal(r.status, 200);
    const reader = r.body!.getReader();
    await reader.read();
    return {
      next: () =>
        reader
          .read()
          .then((v) => new TextDecoder().decode(v.value))
          .catch(() => "closed"),
    };
  }
  const sa = await stream(a, A + "watch/staff"),
    sb = await stream(b, B + "watch/staff");
  const foreign = sb.next();
  const alpha = active("alpha");
  alpha.connection.exec(
    "UPDATE orders SET created=created-61000,deadline=deadline-61000",
  );
  scope.run(alpha, finalize);
  assert.match(await sa.next(), /refresh/);
  assert.deepEqual(
    (await a.call(A + "staff/orders"))
      .map((x: { tableName: string }) => x.tableName)
      .sort(),
    ["Table 1", "Table 5"],
  );
  assert.deepEqual(await b.call(B + "staff/orders"), []);
  await h.call(A + "bill/" + first.token, undefined, 401);
  assert.equal(
    (await g.raw(A + "bill/" + first.token)).headers.get("content-type"),
    "application/pdf",
  );
  await g.call(A + track, order, 409);
  const ready = await stream(g, A + "watch/" + track);
  const another = (await stream(h, A + "watch/order/" + second.token)).next();
  for (const target of ["accepted", "preparing", "ready"])
    await a.call(A + "staff/status", { id: sale.id, target });
  assert.match(await ready.next(), /refresh/);
  assert.equal(
    await Promise.race([
      foreign,
      another,
      new Promise((done) => setTimeout(() => done("quiet"), 150)),
    ]),
    "quiet",
  );
  abort.abort();
  await a.call(A + "staff/pay", {
    id: sale.id,
    method: "Cash",
    confirmMethod: true,
    handover: true,
  });
  assert.equal((await a.call(A + "staff/report/today")).paid, 1000);
  assert.equal((await b.call(B + "staff/report/today")).paid, 0);
  await a.call(A + "staff/backups", {});
  assert.equal((await a.call(A + "staff/backups")).files.length, 1);
  assert.equal((await b.call(B + "staff/backups")).files.length, 0);
  await a.call(A + "staff/customers");
  await a.call(A + "staff/customers/1");
  const snapshot = (await a.call(A + "staff/backups")).files[0].name;
  await a.call(A + "staff/restore", {
    name: snapshot,
    password: login.password,
    confirm: "RESTORE " + snapshot,
  });
  assert.equal((await a.call(A + "staff/report/today")).paid, 1000);
  const forbidden = await fetch(base + A + "staff/catalog", {
    headers: { Origin: "https://wrong.example" },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("access-control-allow-origin"), null);
  const allowed = await fetch(base + A + "staff/catalog", {
    method: "OPTIONS",
    headers: { Origin: origin },
  });
  assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
  assert.equal(allowed.headers.get("access-control-allow-credentials"), "true");
  await a.call(A + "staff/rotate", { id: 1, confirm: true });
  await g.call(A + "menu/" + k1, undefined, 404);
  await g.call(A + track, undefined, 404);
  await a.call(A + "staff/tables", {
    floor: 1,
    id: 2,
    name: "Table 5",
    active: 0,
  });
  await h.call(A + "menu/" + k5, undefined, 404);
  await operator.call(p + "/alpha/status", { active: false });
  await a.call(A + "staff/orders", undefined, 404);
  await operator.call(p + "/alpha/status", { active: true });
  await a.call(A + "staff/orders", undefined, 401);
  assert.equal((await b.call(B + "staff/catalog")).settings.name, "beta");
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import{load,active}from './platform/registry.ts';load();if(active('alpha').connection.prepare('SELECT count(*) n FROM bills').get().n!==2)process.exit(1)",
    ],
    { stdio: "pipe" },
  );
});
