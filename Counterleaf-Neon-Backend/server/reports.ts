import { rewardAmount, staffProgress } from "./loyalty.ts";
import { audit } from "./audit.ts";
import { Router } from "express";
import {
  clock,
  zone,
  check,
  dayOf,
  integer,
  one,
  all,
  run,
  tx,
  digest,
} from "./db.ts";
import { settings } from "./catalog.ts";
import { finalize, selectOrder, present, type Stored } from "./orders.ts";
import type { Period, Product, Report } from "../shared/domain.ts";
export const reports = Router();
export function dateKey(v: unknown) {
  if (v === "today") return dayOf();
  check(
    typeof v === "string" &&
      /^\d{4}-\d\d-\d\d$/.test(v) &&
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString().startsWith(v) &&
      v <= dayOf(),
    "Select a valid date up to today.",
  );
  return v;
}
function fresh(day: string) {
  const rows = all<Stored>(
    selectOrder + "WHERE b.day=? ORDER BY b.issued",
    day,
  ).map((o) => present(o, true));
  const bills = rows.filter((o) => !o.cancellation),
    cancelled = rows.filter((o) => o.cancellation),
    voidTotal = cancelled.reduce((n, o) => n + o.total, 0);
  const products = all<Product>(
    `SELECT i.dish,i.name,SUM(i.qty) qty,SUM(i.amount) amount,
 CASE WHEN COUNT(i.cost)=COUNT(*) THEN SUM(i.qty*i.cost) END cost
 FROM items i JOIN bills b ON b.sale=i.sale WHERE b.day=? AND b.voided IS NULL GROUP BY i.dish,i.name ORDER BY amount DESC`,
    day,
  );
  let discount = 0,
    tax = 0,
    charge = 0;
  const amounts = new Map(products.map((p) => [p.dish + ":" + p.name, p]));
  let paid = 0,
    sales = 0,
    subtotal = 0;
  const payments: Record<string, number> = Object.create(null);
  for (const o of bills) {
    sales += o.total;
    discount += o.discount ?? 0;
    tax += o.tax;
    charge += o.charge;
    if (o.reward) {
      let previous = 0;
      for (const l of o.items) {
        const p = amounts.get(l.dish + ":" + l.name)!;
        p.amount -= rewardAmount(previous + l.amount) - rewardAmount(previous);
        previous += l.amount;
      }
    }
    subtotal += o.subtotal;
    if (o.paid) {
      paid += o.total;
      payments[o.method!] = (payments[o.method!] || 0) + o.total;
    }
  }
  check(
    [subtotal, tax, charge, discount].every(Number.isSafeInteger) &&
      Number.isSafeInteger(sales) &&
      Number.isSafeInteger(voidTotal) &&
      products.every((p) => p.cost === null || Number.isSafeInteger(p.cost)),
    "Report exceeds safe currency range.",
  );
  const expense =
    one<{ amount: number }>("SELECT amount FROM expenses WHERE day=?", day)
      ?.amount ?? null;
  const gross = products.some((p) => p.cost === null)
    ? null
    : subtotal - discount - products.reduce((s, p) => s + p.cost!, 0);
  const net = expense === null || gross === null ? null : gross - expense;
  check(
    [gross, net].every((n) => n === null || Number.isSafeInteger(n)),
    "Report exceeds safe currency range.",
  );
  const editing = all<{ deadline: number }>(
    "SELECT deadline FROM orders WHERE status='submitted' ORDER BY deadline",
  ).filter((o) => dayOf(o.deadline) === day).length;
  const summary = {
    editing,
    day,
    zone: zone(),
    currency: settings().currency,
    cancelled,
    voidTotal,
    count: bills.length,
    sales,
    subtotal,
    discount,
    tax,
    charge,
    paid,
    unpaid: sales - paid,
    payments,
    products,
    gross,
    expense,
    net,
    bills,
  };
  return { ...summary, revision: digest(JSON.stringify(summary)) };
}
export function report(day: string): Report {
  const closed = one<{ closed: number; author: string; report: string }>(
    "SELECT * FROM closes WHERE day=?",
    day,
  );
  const data = closed
    ? {
        ...JSON.parse(closed.report),
        closed: closed.closed,
        author: closed.author,
      }
    : fresh(day);
  const latest = one(
    "SELECT status,filename,error FROM exports WHERE day=? ORDER BY id DESC LIMIT 1",
    day,
  );
  return {
    ...data,
    discount: data.discount ?? 0,
    tax:
      data.tax ??
      data.bills.reduce((n: number, o: { tax: number }) => n + o.tax, 0),
    charge:
      data.charge ??
      data.bills.reduce((n: number, o: { charge: number }) => n + o.charge, 0),
    latest,
    today: dayOf(),
    revision: closed
      ? data.revision
      : digest(JSON.stringify([data.revision, latest])),
  };
}
reports.get("/report/:day", (req, res) => {
  finalize();
  const r = report(dateKey(req.params.day));
  if (!r.closed) for (const o of r.bills) o.loyalty = staffProgress(o.id);
  res.json(r);
});
reports.post("/expense", (req, res) => {
  const day = dateKey(req.body.day);
  tx(() => {
    check(!one("SELECT day FROM closes WHERE day=?", day), "Day closed.", 409);
    audit(
      res.locals.login,
      "expense.update",
      "day",
      day,
      one("SELECT amount FROM expenses WHERE day=?", day),
      { amount: integer(req.body.amount, 99999999999) },
    );
    run(
      "INSERT INTO expenses VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET amount=excluded.amount,author=excluded.author",
      day,
      integer(req.body.amount, 99999999999),
      res.locals.login,
    );
  });
  res.json({});
});
reports.post("/close", (req, res) => {
  const day = dateKey(req.body.day);
  finalize();
  tx(() => {
    if (one("SELECT day FROM closes WHERE day=?", day)) return;
    const data = report(day);
    check(
      data.revision === req.body.revision,
      "Report changed. Review the refreshed totals.",
      409,
    );
    check(!data.editing, "Orders are still in their edit window.", 409);
    check(
      data.bills.every((o) => o.status === "completed" && o.paid),
      "Finish payments and handovers before closing.",
      409,
    );
    audit(res.locals.login, "day.close", "day", day, null, {
      sales: data.sales,
      paid: data.paid,
      count: data.count,
    });
    run(
      "INSERT INTO closes VALUES(?,?,?,?)",
      day,
      res.locals.login,
      Date.now(),
      JSON.stringify(data),
    );
  });
  res.json({});
});

function add(a: number, b: number): number;
function add(a: number | null, b: number | null): number | null;
function add(a: number | null, b: number | null) {
  if (a === null || b === null) return null;
  check(Number.isSafeInteger(a + b), "Period exceeds safe currency range.");
  return a + b;
}
export function period(start: unknown, end: unknown): Period {
  const from = dateKey(start),
    to = dateKey(end);
  const span = (Date.parse(to) - Date.parse(from)) / 86400000;
  check(
    span >= 0 && span < 366,
    "Select 1 to 366 days in chronological order.",
  );
  const days: Period["days"] = [],
    hours = Array<number>(24).fill(0),
    products = new Map<string, Product>(),
    payments: Record<string, number> = Object.create(null);
  const totals: Period["totals"] = {
    subtotal: 0,
    discount: 0,
    tax: 0,
    charge: 0,
    count: 0,
    sales: 0,
    paid: 0,
    unpaid: 0,
    voidTotal: 0,
    voidCount: 0,
    expense: 0,
    gross: 0,
    net: 0,
  };
  const currency = settings().currency;
  for (let i = 0; i <= span; i++) {
    const r = report(
      new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10),
    );
    check(
      r.zone === zone() && r.currency === currency,
      "Select dates with a single business timezone and currency.",
    );
    const {
      day,
      count,
      sales,
      paid,
      unpaid,
      expense,
      gross,
      net,
      closed,
      voidTotal = 0,
    } = r;
    days.push({
      subtotal: r.subtotal,
      discount: r.discount,
      tax: r.tax,
      charge: r.charge,
      day,
      count,
      sales,
      paid,
      unpaid,
      expense,
      gross,
      net,
      closed,
      voidTotal,
    });
    for (const k of [
      "count",
      "subtotal",
      "discount",
      "tax",
      "charge",
      "sales",
      "paid",
      "unpaid",
    ] as const)
      totals[k] = add(totals[k], r[k]);
    for (const k of ["gross", "expense", "net"] as const)
      totals[k] = add(totals[k], r[k]);
    totals.voidTotal = add(totals.voidTotal, voidTotal);
    totals.voidCount += r.cancelled?.length ?? 0;
    for (const [key, n] of Object.entries(r.payments))
      payments[key] = add(payments[key] ?? 0, n);
    for (const o of r.bills) hours[Number(clock(o.issued!).slice(0, 2))]++;
    for (const p of r.products) {
      const key = p.dish + ":" + p.name,
        prior = products.get(key);
      if (prior) {
        prior.qty = add(prior.qty, p.qty);
        prior.amount = add(prior.amount, p.amount);
        prior.cost = add(prior.cost, p.cost);
      } else products.set(key, { ...p });
    }
  }
  const summary = {
    from,
    to,
    zone: zone(),
    currency,
    days,
    hours,
    totals,
    payments,
    products: [...products.values()].sort(
      (a, b) => b.amount - a.amount || b.qty - a.qty || a.dish - b.dish,
    ),
  };
  return { ...summary, revision: digest(JSON.stringify(summary)) };
}
reports.get("/range", (req, res) => {
  finalize();
  res.json(period(req.query.from, req.query.to));
});
