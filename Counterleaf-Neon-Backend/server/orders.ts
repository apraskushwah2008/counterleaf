import { associate, guestProgress, reconcile } from "./loyalty.ts";
import { notify } from "./live.ts";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import {
  tenant,
  clock,
  zone,
  dayOf,
  all,
  one,
  check,
  integer,
  field,
  run,
  tx,
  digest,
  token,
} from "./db.ts";
import { menuDishes, settings } from "./catalog.ts";
import {
  totals,
  type Choice,
  type Dish,
  type Order,
  type Line,
  type Settings,
} from "../shared/domain.ts";
export const orders = Router();
orders.post(["/menu/:key", "/order/:key"], (req, res, next) => {
  if (tenant())
    check(
      req.body &&
        !Object.keys(req.body).some((k) =>
          /^(table|seat|restaurant|floor)(id|key|name|token)?$/i.test(k),
        ),
      "Use the scanned table.",
      400,
    );
  next();
});
function table(key: string) {
  const t = one<{
    id: number;
    paused: number;
    floor: number;
    tableName: string;
    floorName: string;
  }>(
    `SELECT t.id,t.paused,t.floor,t.name tableName,f.name floorName FROM tables t JOIN floors f ON t.floor=f.id WHERE t.token=? AND t.active AND f.active`,
    key,
  );
  check(t, "Table unavailable. Please ask at the counter.", 404);
  return t;
}
orders.get("/menu/:key", (req, res) => {
  const { paused, id, tableName, floorName } = table(req.params.key);
  finalize();
  const { name, tax, charge, currency } = settings();
  check(name, "The menu is being set up. Please ask at the counter.");
  res.json({
    loyalty: guestProgress(res.locals.visit.digest),
    paused,
    tableName,
    floorName,
    settings: { name, tax, charge, currency },
    history: all(
      `SELECT id,token,created,total,b.paid,
      CASE WHEN b.voided IS NOT NULL THEN 'cancelled' WHEN status='preparing' THEN 'accepted' ELSE status END status
      FROM orders o LEFT JOIN bills b ON b.sale=o.id WHERE guest=? AND seat=? ORDER BY created DESC,id DESC`,
      res.locals.visit.digest,
      id,
    ),
    categories: all(
      "SELECT * FROM categories WHERE active ORDER BY position,id",
    ),
    dishes: menuDishes(),
  });
});
type Snapshot = Omit<Settings, "base" | "methods">;
function quote(body: any, s: Snapshot) {
  check(
    Array.isArray(body.items) && body.items.length && body.items.length <= 50,
    "Select between 1 and 50 different dishes.",
  );
  const seen = new Set<number>();
  const lines = body.items.map((i: any) => {
    const dish = integer(i?.dish),
      qty = integer(i?.qty, 99, 1);
    check(!seen.has(dish), "Duplicate dish.");
    seen.add(dish);
    const d = one<Omit<Dish, "options"> & { options: string }>(
      "SELECT * FROM dishes WHERE id=? AND active AND category IN (SELECT id FROM categories WHERE active)",
      dish,
    );
    check(d, "A dish is no longer available. Refresh your selection.", 409);
    const available: Choice[] = JSON.parse(d.options),
      requested = i.choices ?? [];
    check(
      Array.isArray(requested) && requested.length <= 24,
      "Check dish options.",
    );
    let price = d.price,
      cost = d.cost ?? null;
    const groups = new Set<string>();
    const choices = requested.map((x) => {
      const option = available.find(
        (v) => v.group === x?.group && v.name === x?.name,
      );
      check(
        option && !groups.has(option.group),
        "Choose one available option per group.",
        409,
      );
      groups.add(option.group);
      price += option.price;
      cost = cost === null || option.cost == null ? null : cost + option.cost;
      return { group: option.group, name: option.name, price: option.price };
    });
    return {
      dish,
      choices,
      itemNote: field(i.itemNote ?? "", 160, true),
      basePrice: d.price,
      name: d.name,
      price,
      qty,
      amount: price * qty,
      cost,
    };
  }) as (Line & { basePrice: number; cost: number | null })[];
  const amount = totals(
    lines.reduce((s, l) => s + l.amount, 0),
    s,
  );
  check(
    body.expected === amount.total,
    "The price changed. Review the updated menu and try again.",
    409,
  );
  return { ...amount, notes: field(body.notes ?? "", 400, true), lines };
}
function replaceItems(id: number, q: ReturnType<typeof quote>) {
  run("DELETE FROM items WHERE sale=?", id);
  for (const l of q.lines)
    run(
      "INSERT INTO items VALUES(?,?,?,?,?,?,?,?,?,?)",
      id,
      l.dish,
      l.name,
      l.price,
      l.qty,
      l.amount,
      l.cost,
      JSON.stringify(l.choices),
      l.itemNote ?? "",
      l.basePrice,
    );
}
const limit = rateLimit({ windowMs: 60000, limit: 120 });
orders.post("/menu/:key", limit, (req, res) => {
  const key = String(req.params.key),
    b = req.body;

  check(
    typeof b.request === "string" && /^[a-f0-9]{64}$/.test(b.request),
    "Invalid request key.",
  );
  const result = tx(() => {
    const guest = res.locals.visit.digest;
    const request = digest(guest + ":" + key + ":" + b.request);
    const prior = one<{ token: string }>(
      "SELECT token FROM orders WHERE request=?",
      request,
    );
    if (prior) return prior;
    const t = table(key),
      s = settings();
    check(!t.paused, "Ordering is temporarily paused at this table.", 409);
    check(s.name, "Menu unavailable.");
    const q = quote(b, s);
    const seller = {
      name: s.name,
      address: s.address,
      contact: s.contact,
      currency: s.currency,
      invoice: s.invoice,
      tax: s.tax,
      charge: s.charge,
    };
    const access = token(),
      now = Date.now();
    check(
      !one("SELECT day FROM closes WHERE day=?", dayOf(now + 60000)),
      "Ordering is closed for today.",
      409,
    );
    const row = run(
      `INSERT INTO orders(id,token,request,seat,floor,floorName,tableName,notes,status,created,deadline,seller,subtotal,tax,charge,total,guest)
 VALUES((SELECT high+1 FROM order_sequence),?,?,?,?,?,?,?,'submitted',?,?,?,?,?,?,?,?)`,
      access,
      request,
      t.id,
      t.floor,
      t.floorName,
      t.tableName,
      q.notes,
      now,
      now + 60000,
      JSON.stringify(seller),
      q.subtotal,
      q.tax,
      q.charge,
      q.total,
      guest,
    );
    associate(Number(row.lastInsertRowid), guest);
    const email = res.locals.visit.email;
    run(
      "INSERT OR IGNORE INTO customers(email,created) VALUES(?,?)",
      email,
      Date.now(),
    );
    run(
      "INSERT INTO customer_orders SELECT ?,id FROM customers WHERE email=?",
      row.lastInsertRowid,
      email,
    );
    replaceItems(Number(row.lastInsertRowid), q);
    return { token: access };
  });
  schedule();
  res.json(result);
});
export type Stored = Order & {
  voided: number | null;
  voidBy: string | null;
  voidReason: string | null;
  cashier: string | null;
  completed: number | null;
  seller: string;
  token: string;
  seat: number;
  finalized: number | null;
  day: string;
};
export const selectOrder =
  "SELECT o.*,b.number,b.paid,b.method,b.issued,b.day,b.cashier,b.voided,b.voidBy,b.voidReason,b.paymentVersion,l.discount,l.reward FROM orders o LEFT JOIN loyalty_orders l ON l.sale=o.id LEFT JOIN bills b ON b.sale=o.id ";
export function present(o: Stored, internal = false): Order {
  const {
    id,
    status,
    floorName,
    tableName,
    notes,
    created,
    deadline,
    subtotal,
    tax,
    charge,
    total,
    number,
    paid,
    method,
    issued,
  } = o;
  const items = all<Omit<Line, "choices"> & { choices: string }>(
    "SELECT dish,name,qty,price,amount,choices,itemNote FROM items WHERE sale=? ORDER BY dish",
    id,
  ).map((l) => ({ ...l, choices: JSON.parse(l.choices) }));
  return {
    ...(o.reward ? { reward: true, discount: o.discount } : {}),
    ...(internal && issued
      ? {
          paymentVersion: o.paymentVersion,
          ...(o.voided
            ? {
                cancellation: {
                  at: o.voided,
                  by: o.voidBy!,
                  reason: o.voidReason!,
                },
              }
            : {}),
          receipt: {
            seller: JSON.parse(o.seller),
            time: o.day + " " + clock(issued) + " " + zone(),
            cashier: o.cashier,
            paidAt: paid ? clock(paid) : null,
            handedOverAt: o.completed ? clock(o.completed) : null,
          },
        }
      : {}),
    id,
    status: o.voided
      ? "cancelled"
      : !internal && status === "preparing"
        ? "accepted"
        : status,
    floorName,
    tableName,
    notes,
    created,
    deadline,
    subtotal,
    tax,
    charge,
    total,
    items,
    number,
    paid,
    method,
    issued,
    currency: JSON.parse(o.seller).currency,
  };
}
export function owned(key: string) {
  const o = one<Stored>(selectOrder + "WHERE token=?", key);
  check(o, "Order not found.", 404);
  return o;
}
orders.get("/order/:key", (req, res) => {
  finalize();
  res.json({
    order: present(owned(req.params.key)),
    supportsSendNow: !tenant(),
    tableToken: tenant() ? res.locals.visit?.seatToken : undefined,
    now: Date.now(),
    expires: res.locals.visit?.expires,
  });
});
orders.post("/order/:key", limit, (req, res) => {
  if (req.body?.action === "sendNow") {
    check(!tenant(), "Orders finalize after one minute.", 409);
    const { id } = owned(String(req.params.key));
    if (finalizeOrder(id, true)) {
      // The order POST middleware also refreshes this guest's screens.
      notify("staff");
      schedule();
    }
    res.json({});
    return;
  }
  tx(() => {
    const o = owned(String(req.params.key));
    check(
      o.status === "submitted" && Date.now() < o.deadline,
      "Editing has ended.",
      409,
    );
    const q = quote(req.body, JSON.parse(o.seller));
    check(Date.now() < o.deadline, "Editing has ended.", 409);
    run(
      "UPDATE orders SET notes=?,subtotal=?,tax=?,charge=?,total=? WHERE id=?",
      q.notes,
      q.subtotal,
      q.tax,
      q.charge,
      q.total,
      o.id,
    );
    replaceItems(o.id, q);
  });
  res.json({});
});
// Only the first of a tap, a retry and the deadline timer can issue a bill.
function finalizeOrder(id: number, sendNow = false) {
  return tx(() => {
    const o = one<{ deadline: number }>(
      "SELECT deadline FROM orders WHERE id=? AND status='submitted'",
      id,
    );
    if (!o) return false;
    const issued = sendNow ? Math.min(Date.now(), o.deadline) : o.deadline;
    const changed = one(
      `SELECT i.dish FROM items i JOIN dishes d ON i.dish=d.id JOIN categories c ON d.category=c.id
 WHERE i.sale=? AND (NOT d.active OR NOT c.active OR coalesce(i.basePrice,i.price)!=d.price OR i.name!=d.name OR EXISTS(
 SELECT 1 FROM json_each(i.choices) x WHERE NOT EXISTS(
 SELECT 1 FROM json_each(d.options) y WHERE x.value->>'group'=y.value->>'group' AND x.value->>'name'=y.value->>'name' AND x.value->>'price'=y.value->>'price')))`,
      id,
    );
    const day = dayOf(issued);
    const rejected = changed || one("SELECT day FROM closes WHERE day=?", day);
    run(
      "UPDATE orders SET status=?,finalized=? WHERE id=?",
      rejected ? "rejected" : "sent",
      issued,
      id,
    );
    if (!rejected)
      run(
        "INSERT INTO bills(sale,number,day,issued) VALUES(?,?,?,?)",
        id,
        "B-" + day.replaceAll("-", "") + "-" + String(id).padStart(5, "0"),
        day,
        issued,
      );
    if (!rejected) reconcile(id);
    return true;
  });
}
export function finalize() {
  const due = all<{ id: number }>(
    "SELECT id FROM orders WHERE status='submitted' AND deadline<=?",
    Date.now(),
  );
  for (const { id } of due) {
    if (!finalizeOrder(id)) continue;
    notify("order/" + id);
    notify("staff");
  }
}
const single: { timer?: NodeJS.Timeout } = {};
export function schedule() {
  const jobs = tenant() ?? single;
  clearTimeout(jobs.timer);
  const next = one<{ deadline: number }>(
    "SELECT deadline FROM orders WHERE status='submitted' ORDER BY deadline LIMIT 1",
  );
  if (next)
    jobs.timer = setTimeout(
      () => {
        try {
          finalize();
          schedule();
        } catch {
          console.error("Finalization delayed, retrying");
          jobs.timer = setTimeout(schedule, 1000);
        }
      },
      Math.max(1, next.deadline - Date.now()),
    ).unref();
}
