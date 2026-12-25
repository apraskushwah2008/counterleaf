import { segments, matching } from "../shared/customerFilters.ts";
import { Router } from "express";
import ExcelJS from "exceljs";
import { all, dayOf, integer, zone, check } from "./db.ts";
import { audit } from "./audit.ts";
import { enabled } from "./enroll.ts";
export const customers = Router();
function directory() {
  const day = dayOf(),
    month = day.slice(0, 7);
  const rows = all<{
    id: number;
    email: string;
    created: number;
    verified: number;
    first: string | null;
    last: string | null;
    visits: number;
    recent: number;
    orders: number;
    spent: number;
    savings: number;
    rewards: number;
    credits: number;
    today: number;
  }>(
    `
 WITH activity AS (
 SELECT x.customer,o.id,b.paid,b.voided,o.total,
 CASE WHEN b.paid IS NOT NULL AND b.voided IS NULL AND o.completed IS NOT NULL THEN b.day END visit,
 CASE WHEN v.sale IS NOT NULL THEN l.discount ELSE 0 END saving
 FROM customer_orders x JOIN orders o ON o.id=x.sale AND o.status!='submitted' LEFT JOIN bills b ON b.sale=o.id
 LEFT JOIN loyalty_visits v ON v.sale=o.id LEFT JOIN loyalty_orders l ON l.sale=v.sale
 ), credits AS (SELECT member,count(*) credits,max(CASE WHEN day=? THEN 1 ELSE 0 END) today FROM loyalty_visits WHERE substr(day,1,7)=? GROUP BY member)
 SELECT c.id,c.email,c.created,c.member IS NOT NULL verified,min(a.visit) first,max(a.visit) last,
 count(DISTINCT a.visit) visits,count(DISTINCT CASE WHEN substr(a.visit,1,7)=? THEN a.visit END) recent,
 count(a.id) orders,sum(CASE WHEN a.paid IS NOT NULL AND a.voided IS NULL THEN a.total ELSE 0 END) spent,
 coalesce(sum(a.saving),0) savings,count(CASE WHEN a.saving>0 THEN 1 END) rewards,
 coalesce(p.credits,0) credits,coalesce(p.today,0) today
 FROM customers c LEFT JOIN activity a ON a.customer=c.id LEFT JOIN credits p ON p.member=c.member
 GROUP BY c.id,p.credits,p.today ORDER BY last DESC NULLS LAST,c.created DESC,c.id DESC`,
    day,
    month,
    month,
  );
  return {
    month,
    zone: zone(),
    enabled,
    rows: rows.map((r) => ({
      ...r,
      eligible: enabled && !r.today && r.credits % 6 === 5,
    })),
  };
}
export type Directory = ReturnType<typeof directory>;
customers.get("/customers", (_, res) => res.json(directory()));
function history(id: number) {
  return {
    entries: all<{
      entered: number;
      floorName: string | null;
      tableName: string | null;
    }>(
      "SELECT entered,floorName,tableName FROM customer_entries WHERE customer=? ORDER BY entered DESC",
      id,
    ),
    orders: all<{
      id: number;
      created: number;
      status: string;
      total: number;
      floorName: string;
      tableName: string;
      number: string | null;
      paid: number | null;
      method: string | null;
      voided: number | null;
      verified: number;
      items: string;
      discount: number;
    }>(
      `SELECT o.id,o.created,o.status,o.total,o.floorName,o.tableName,b.number,b.paid,b.method,b.voided,l.sale IS NOT NULL verified,coalesce(l.discount,0) discount,
(SELECT group_concat(qty||' × '||name,', ') FROM items WHERE sale=o.id) items
FROM customer_orders x JOIN orders o ON o.id=x.sale AND o.status!='submitted' LEFT JOIN bills b ON b.sale=o.id LEFT JOIN loyalty_orders l ON l.sale=o.id WHERE x.customer=? ORDER BY o.created DESC,o.id DESC`,
      id,
    ),
    payments: all<{
      sale: number;
      at: number;
      action: string;
      method: string | null;
      prior: string | null;
    }>(
      `SELECT x.sale,a.at,a.action,json_extract(a.result,'$.method') method,json_extract(a.previous,'$.method') prior FROM customer_orders x JOIN audit a ON a.entity='bill' AND a.target=cast(x.sale AS TEXT) WHERE x.customer=? AND a.action LIKE 'payment.%' ORDER BY a.id DESC`,
      id,
    ),
  };
}
export type History = ReturnType<typeof history>;
customers.get("/customers/:id", (req, res) =>
  res.json(history(integer(Number(req.params.id)))),
);
customers.post("/customers/export", async (req, res) => {
  const data = directory(),
    { month } = data;
  const filter = integer(req.body?.filter, segments(data).length - 1);
  const query = req.body?.query;
  check(
    typeof query === "string" && query.length <= 254,
    "Invalid email search.",
  );
  const records = matching(data, filter, query);
  check(records.length, "No matching customers.");
  const book = new ExcelJS.Workbook(),
    s = book.addWorksheet("Customers", {
      views: [{ state: "frozen", ySplit: 1 }],
    });
  s.addRow([
    "Email",
    "Ever verified",
    "First entry",
    "First visit",
    "Last visit",
    "Completed visits",
    "Visits " + month,
    "Orders",
    "Total paid",
    "Rewards used",
    "Total saved",
    "Reward visits " + month,
    "Eligible today",
  ]);
  for (const r of records)
    s.addRow([
      r.email,
      r.verified ? "Yes" : "No",
      dayOf(r.created),
      r.first,
      r.last,
      r.visits,
      r.recent,
      r.orders,
      r.spent / 100,
      r.rewards,
      r.savings / 100,
      r.credits,
      r.eligible ? "Yes" : "No",
    ]);
  s.columns.forEach((c, i) => {
    c.width = i === 0 ? 40 : 23;
  });
  for (const i of [9, 11]) s.getColumn(i).numFmt = "#,##0.00";
  s.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  s.getRow(1).fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FFA83120" },
  };
  s.autoFilter = "A1:M1";
  const file = await book.xlsx.writeBuffer();
  audit(res.locals.login, "customers.export", "customers", "directory", null, {
    count: records.length,
  });
  res.attachment("Customers-" + dayOf() + ".xlsx").send(Buffer.from(file));
});
