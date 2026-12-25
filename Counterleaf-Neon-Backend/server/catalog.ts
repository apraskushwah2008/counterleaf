import { createHash } from "node:crypto";
import { audit } from "./audit.ts";
import { identity, session } from "./auth.ts";
import { Router } from "express";
import QR from "qrcode";
import { wifiStatus, menuBase, qrLink } from "./wifi.ts";
import {
  tenant,
  all,
  one,
  field,
  integer,
  check,
  token,
  run,
  tx,
} from "./db.ts";
import { preparePhoto, readDish } from "./photos.ts";
import type { Choice, Settings, Seat, Group } from "../shared/domain.ts";
export function settings(): Settings {
  const row = one<Omit<Settings, "invoice"> & { invoice: string }>(
    "SELECT * FROM restaurant",
  )!;
  return {
    ...row,
    base: tenant() ? tenant()!.origin + "/r/" + tenant()!.slug : row.base,
    invoice: JSON.parse(row.invoice),
  };
}
export const catalog = Router();
function options(input: unknown) {
  check(Array.isArray(input) && input.length <= 24, "Use at most 24 choices.");
  const seen = new Set<string>();
  return input.map((x) => {
    const group = field(x?.group, 40),
      name = field(x?.name, 50),
      key = JSON.stringify([group, name]);
    check(!seen.has(key), "Duplicate choice.");
    seen.add(key);
    return {
      group,
      name,
      price: integer(x.price),
      cost: x.cost == null ? null : integer(x.cost),
    };
  });
}
export function menuDishes(internal = false) {
  return all<{ options: string }>(
    internal
      ? "SELECT * FROM dishes ORDER BY position,id"
      : "SELECT id,name,category,description,image,position,price,active,options FROM dishes WHERE category IN (SELECT id FROM categories WHERE active) ORDER BY position,id",
  ).map((d) => {
    const choices: Choice[] = JSON.parse(d.options);
    return {
      ...d,
      options: internal
        ? choices
        : choices.map(({ group, name, price }) => ({ group, name, price })),
    };
  });
}
export function save(
  table: "floors" | "tables" | "categories" | "dishes",
  id: unknown,
  values: Record<string, string | number | null>,
) {
  const cols = Object.keys(values);
  if (id === undefined)
    return Number(
      run(
        "INSERT INTO " +
          table +
          " (" +
          cols.join() +
          ") VALUES (" +
          cols.map(() => "?").join() +
          ")",
        ...Object.values(values),
      ).lastInsertRowid,
    );
  const rowId = integer(id);
  check(
    run(
      "UPDATE " +
        table +
        " SET " +
        cols.map((k) => k + "=?").join() +
        " WHERE id=?",
      ...Object.values(values),
      rowId,
    ).changes,
    "Entry no longer exists.",
    404,
  );
  return rowId;
}
catalog.get("/catalog", (_req, res) =>
  res.json({
    role: res.locals.role,
    login: res.locals.login,
    ...(res.locals.role === "owner"
      ? {
          settings: settings(),
          wifi: tenant() ? undefined : wifiStatus(),
          floors: all("SELECT * FROM floors ORDER BY position,id"),
          tables: all("SELECT * FROM tables ORDER BY floor,name"),
          categories: all("SELECT * FROM categories ORDER BY position,id"),
          dishes: menuDishes(true),
        }
      : {
          settings: {
            methods: res.locals.role === "cashier" ? settings().methods : "",
          },
          dishes:
            res.locals.role === "cashier"
              ? all("SELECT id,name,active FROM dishes ORDER BY name")
              : [],
        }),
  }),
);
catalog.get("/logo/:id", (req, res) => {
  const row = one<{ image: Uint8Array }>(
    "SELECT image FROM invoice_logos WHERE id=?",
    req.params.id,
  );
  check(row, "Logo unavailable.", 404);
  res.type("png").send(Buffer.from(row.image));
});
catalog.post("/invoice", readDish, async (req, res) => {
  const b = req.body;
  const image = req.file
    ? await preparePhoto(req.file.buffer, true)
    : undefined;
  check(identity(session(req)) === res.locals.login, "Sign in again.", 401);
  check(Array.isArray(b.taxes) && b.taxes.length <= 6, "Add up to six taxes.");
  const seen = new Set<string>();
  let total = 0;
  const taxes = b.taxes.map((t: { label: string; rate: number }) => {
    const label = field(t?.label, 30),
      rate = integer(t.rate, 10000, 1);
    check(!seen.has(label.toLowerCase()), "Use different tax names.");
    seen.add(label.toLowerCase());
    total += rate;
    return { label, rate };
  });
  const invoice = {
    taxes,
    registration: field(b.registration, 100, true),
    email: field(b.email, 100, true),
    footer: field(b.footer, 180, true),
    service: field(b.service, 30, true),
  };
  const summary = ({ name, tax, charge, invoice }: Settings) => ({
    name,
    tax,
    charge,
    taxes: invoice?.taxes
      ?.map((t) => t.label + " " + t.rate / 100 + "%")
      .join(", "),
    service: invoice?.service,
    logo: invoice?.logo,
  });
  tx(() => {
    const before = settings();
    const logo = image
      ? createHash("sha256").update(image).digest("hex")
      : b.removeLogo === true
        ? undefined
        : before.invoice?.logo;
    if (image && logo)
      run("INSERT OR IGNORE INTO invoice_logos VALUES(?,?)", logo, image);
    run(
      "UPDATE restaurant SET name=?,address=?,contact=?,tax=?,charge=?,invoice=?",
      field(b.name),
      field(b.address, 250, true),
      field(b.contact, 120, true),
      integer(total, 10000),
      integer(b.charge, 10000),
      JSON.stringify({ ...invoice, logo }),
    );
    audit(
      res.locals.login,
      "invoice.update",
      "restaurant",
      1,
      summary(before),
      summary(settings()),
    );
  });
  res.json({});
});
catalog.post("/settings", ({ body: b }, res) => {
  const currency = field(b.currency, 3).toUpperCase(),
    base = tenant() ? "" : field(b.base, 250, true).replace(/\/$/, "");
  check(
    !base ||
      (/^https?:\/\//.test(base) &&
        URL.canParse(base) &&
        new URL(base).origin === base),
    "Enter the origin only, such as https://menu.example.com",
  );
  check(
    Intl.supportedValuesOf("currency").includes(currency) &&
      new Intl.NumberFormat("en", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits === 2,
    "Choose a currency using two decimal places.",
  );
  check(
    settings().currency === currency || !one("SELECT id FROM orders LIMIT 1"),
    "Currency is fixed after the first order.",
  );
  const methods = field(b.methods, 200, true)
    .split(",")
    .map((s: string) => s.trim())
    .filter(Boolean);
  tx(() => {
    const previous = settings();
    run(
      "UPDATE restaurant SET name=?,address=?,contact=?,currency=?,tax=?,charge=?,methods=?,base=?,delayMinutes=?",
      field(b.name),
      field(b.address, 250, true),
      field(b.contact, 120, true),
      currency,
      previous.invoice?.taxes
        ? previous.tax
        : integer(b.tax ?? previous.tax, 10000),
      previous.invoice?.taxes
        ? previous.charge
        : integer(b.charge ?? previous.charge, 10000),
      [...new Set(methods)].join(","),
      base,
      b.delayMinutes === undefined
        ? (previous.delayMinutes ?? null)
        : b.delayMinutes === null
          ? null
          : integer(b.delayMinutes, 1440, 1),
    );
    const summary = ({
      name,
      currency,
      tax,
      charge,
      methods,
      delayMinutes,
    }: Settings) => ({ name, currency, tax, charge, methods, delayMinutes });
    audit(
      res.locals.login,
      "settings.update",
      "restaurant",
      1,
      summary(previous),
      summary(settings()),
    );
  });
  res.json({});
});
catalog.post("/categories", ({ body: b }, res) => {
  tx(() => {
    const summary = (id: number) =>
      one("SELECT name,active,position FROM categories WHERE id=?", id);
    const previous = b.id === undefined ? null : summary(integer(b.id));
    const id = save("categories", b.id, {
      name: field(b.name),
      position: integer(b.position),
      active: integer(b.active, 1),
    });
    audit(
      res.locals.login,
      "categories.update",
      "categories",
      id,
      previous,
      summary(id),
    );
  });
  res.json({});
});
catalog.post("/stock", ({ body: b }, res) => {
  tx(() => {
    const summary = (id: number) =>
      one("SELECT name,active FROM dishes WHERE id=?", id);
    const previous = b.id === undefined ? null : summary(integer(b.id));
    const id = save("dishes", integer(b.id), {
      active: integer(b.active, 1),
      updated: Date.now(),
    });
    audit(
      res.locals.login,
      "stock.update",
      "dishes",
      id,
      previous,
      summary(id),
    );
  });
  res.json({});
});
catalog.post("/dishes", readDish, async (req, res) => {
  const { body: b, file } = req;
  const category = integer(b.category);
  const photo = file ? await preparePhoto(file.buffer) : null;
  const image = photo
    ? "/food/" + token() + ".webp"
    : field(b.image, 1000, true);
  tx(() => {
    check(
      one("SELECT id FROM categories WHERE id=?", category),
      "Choose a category.",
    );
    check(
      !image ||
        photo ||
        (image.startsWith("https://") && URL.canParse(image)) ||
        (b.id !== undefined &&
          one(
            "SELECT 1 FROM dish_photos WHERE dish=? AND path=?",
            integer(b.id),
            image,
          )),
      "Choose a photo or enter an HTTPS image URL.",
    );
    const now = Date.now();
    check(identity(session(req)) === res.locals.login, "Sign in again.", 401);
    const previous =
      b.id === undefined
        ? null
        : one(
            "SELECT name,active,price,cost,options FROM dishes WHERE id=?",
            integer(b.id),
          );
    const id = save("dishes", b.id, {
      category,
      name: field(b.name),
      position: integer(b.position),
      active: integer(b.active, 1),
      image,
      description: field(b.description, 500, true),
      price: integer(b.price),
      ...(b.options !== undefined
        ? { options: JSON.stringify(options(b.options)) }
        : {}),
      cost: b.cost === null ? null : integer(b.cost),
      updated: now,
      ...(b.id === undefined ? { created: now } : {}),
    });
    audit(
      res.locals.login,
      "dish.save",
      "dish",
      id,
      previous,
      one("SELECT name,active,price,cost,options FROM dishes WHERE id=?", id),
    );
    if (photo)
      run(
        "INSERT INTO dish_photos VALUES(?,?,?) ON CONFLICT(dish) DO UPDATE SET path=excluded.path,image=excluded.image",
        id,
        image,
        photo,
      );
    else run("DELETE FROM dish_photos WHERE dish=? AND path<>?", id, image);
  });
  res.json({});
});
catalog.post("/floors", ({ body: b }, res) => {
  tx(() => {
    const summary = (id: number) =>
      one("SELECT name,active,position FROM floors WHERE id=?", id);
    const previous = b.id === undefined ? null : summary(integer(b.id));
    const id = save("floors", b.id, {
      name: field(b.name),
      position: integer(b.position),
      active: integer(b.active, 1),
    });
    audit(
      res.locals.login,
      "floors.update",
      "floors",
      id,
      previous,
      summary(id),
    );
  });
  res.json({});
});
catalog.post("/tables", ({ body: b }, res) => {
  const floor = integer(b.floor);
  check(
    one<Group>("SELECT * FROM floors WHERE id=?", floor),
    "Select a floor.",
  );
  const now = Date.now();
  tx(() => {
    const summary = (id: number) =>
      one("SELECT name,active,floor FROM tables WHERE id=?", id);
    const previous = b.id === undefined ? null : summary(integer(b.id));
    const id = save("tables", b.id, {
      name: field(b.name),
      floor,
      active: integer(b.active, 1),
      updated: now,
      ...(b.id === undefined ? { created: now, token: token() } : {}),
    });
    audit(
      res.locals.login,
      "tables.update",
      "tables",
      id,
      previous,
      summary(id),
    );
  });
  res.json({});
});
catalog.post("/pause", ({ body: b }, res) => {
  const id = integer(b.id),
    paused = integer(b.paused, 1);
  tx(() => {
    const before = one("SELECT paused FROM tables WHERE id=?", id);
    save("tables", id, { paused, updated: Date.now() });
    audit(
      res.locals.login,
      paused ? "table.pause" : "table.resume",
      "tables",
      id,
      before,
      { paused },
    );
  });
  res.json({});
});
catalog.post("/rotate", ({ body: b }, res) => {
  check(b.confirm === true, "Confirm QR replacement.");
  tx(() => {
    const summary = (id: number) =>
      one("SELECT name FROM tables WHERE id=?", id);
    const previous = b.id === undefined ? null : summary(integer(b.id));
    const id = save("tables", integer(b.id), {
      token: token(),
      updated: Date.now(),
    });
    audit(
      res.locals.login,
      "rotate.update",
      "tables",
      id,
      previous,
      summary(id),
    );
  });
  res.json({});
});
catalog.get("/qr/:id", async (req, res) => {
  const seat = one<Seat>(
    "SELECT * FROM tables WHERE id=? AND active AND floor IN (SELECT id FROM floors WHERE active)",
    integer(Number(req.params.id)),
  );
  const base = tenant()
    ? settings().base
    : menuBase(settings().base, wifiStatus(), req.query.mode === "ip");
  check(
    seat && base,
    "Check the Wi-Fi connection or set a public URL and select an active table.",
  );
  const png = await QR.toBuffer(qrLink(base, seat.token), {
    width: 720,
    errorCorrectionLevel: "M",
  });
  res.type("png").send(png);
});
