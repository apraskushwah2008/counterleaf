import ExcelJS from "exceljs";
import { Router } from "express";
import { details, type Period, type Report } from "../shared/domain.ts";
import { check, clock, one, tx, run } from "./db.ts";
import { period, dateKey, report } from "./reports.ts";
import { finalize } from "./orders.ts";
const decimal = (n: number | null) => (n === null ? null : n / 100);
export async function workbook(r: Report) {
  const wb = new ExcelJS.Workbook();
  function sheet(
    name: string,
    headers: string[],
    widths: number[],
    money: number[],
  ) {
    const ws = wb.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    ws.columns = headers.map((header, i) => ({ header, width: widths[i] }));
    for (const n of money)
      ws.getColumn(n).numFmt = "#,##0.00;[Red](#,##0.00);0.00";
    const header = ws.getRow(1);
    header.height = 25;
    header.eachCell((c) => {
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF993521" },
      };
      c.alignment = { vertical: "middle", horizontal: "center" };
    });
    return ws;
  }
  const summary = sheet(
    "Daily Summary",
    [
      "Business date",
      "Bills",
      "Sales",
      "Paid",
      "Unpaid",
      "Expenses",
      "Est. gross",
      "Est. net",
      "P&L coverage",
      "Currency",
      "Time zone",
      "Day status",
    ],
    [18, 10, 18, 18, 18, 18, 18, 18, 44, 14, 24, 16],
    [3, 4, 5, 6, 7, 8],
  );
  summary.addRow([
    new Date(r.day),
    r.count,
    ...[r.sales, r.paid, r.unpaid, r.expense, r.gross, r.net].map(decimal),
    r.net === null
      ? "Missing " +
        [
          r.gross === null ? "dish costs" : "",
          r.expense === null ? "expenses" : "",
        ]
          .filter(Boolean)
          .join(" and ")
      : "Estimate",
    r.currency,
    r.zone,
    r.closed ? "Closed" : "Open",
  ]);
  summary.getCell("A2").numFmt = "yyyy-mm-dd";
  summary.addRow([]);
  summary.addRow(["Payment method", "", "Received"]).font = { bold: true };
  for (const [m, n] of Object.entries(r.payments))
    summary.addRow([m, null, decimal(n)]);
  for (const [label, value] of [
    ["Gross food", r.subtotal],
    ["Loyalty discounts", r.discount],
    ["Tax", r.tax],
    ["Service charges", r.charge],
  ] as const)
    summary.addRow([label, null, decimal(value)]);
  const sales = sheet(
    "Bills",
    [
      "Bill",
      "Order",
      "Local time",
      "Floor",
      "Table",
      "Items",
      "Subtotal",
      "Tax",
      "Service charge",
      "Total",
      "Payment",
      "Method",
      "Received at",
      "Loyalty discount",
    ],
    [26, 12, 15, 22, 20, 60, 18, 16, 18, 18, 14, 18, 17, 22],
    [7, 8, 9, 10, 14],
  );
  summary.addRow([
    "Voided bills",
    r.cancelled?.length ?? 0,
    decimal(r.voidTotal ?? 0),
  ]);
  for (const o of [...r.bills, ...(r.cancelled ?? [])]) {
    const row = sales.addRow([
      o.number,
      o.id,
      clock(o.issued!),
      o.floorName,
      o.tableName,
      o.items
        .map((l) =>
          [l.qty + " x " + l.name, details(l, o.currency)]
            .filter(Boolean)
            .join(" · "),
        )
        .join(", "),
      ...[o.subtotal, o.tax, o.charge, o.total].map(decimal),
      o.cancellation ? "Void" : o.paid ? "Paid" : "Unpaid",
      o.method,
      o.paid ? clock(o.paid) : null,
      decimal(o.discount ?? 0),
    ]);
    row.getCell(6).alignment = { wrapText: true };
  }
  const products = sheet(
    "Product Sales",
    ["Product", "Qty", "Sales", "Cost", "Est. gross"],
    [44, 14, 18, 18, 18],
    [3, 4, 5],
  );
  for (const p of r.products)
    products.addRow([
      p.name,
      p.qty,
      decimal(p.amount),
      decimal(p.cost),
      p.cost === null ? null : decimal(p.amount - p.cost),
    ]);
  return wb.xlsx.writeBuffer();
}
export const journal = Router();
journal.post("/export", async (req, res) => {
  const day = dateKey(req.body.day);
  finalize();
  const r = report(day);
  const filename = tx(() => {
    const n = one<{ n: number }>(
      "SELECT COUNT(*) n FROM exports WHERE day=?",
      day,
    )!.n;
    const name = "Journal_" + day + (n ? "_r" + (n + 1) : "") + ".xlsx";
    run(
      "INSERT INTO exports(day,author,created,filename,status) VALUES(?,?,?,?,'Generating')",
      day,
      res.locals.login,
      Date.now(),
      name,
    );
    return name;
  });
  try {
    const bytes = await workbook(r);
    run(
      "UPDATE exports SET status='Generated · save unconfirmed' WHERE filename=?",
      filename,
    );
    res
      .set("X-Journal-Filename", filename)
      .attachment(filename)
      .send(Buffer.from(bytes));
  } catch {
    run(
      "UPDATE exports SET status='Failed',error='Workbook generation failed. Retry export.' WHERE filename=?",
      filename,
    );
    res
      .status(500)
      .json({ error: "Workbook generation failed. Retry export." });
  }
});
journal.post("/download", ({ body: b }, res) => {
  check(typeof b.filename === "string", "Invalid file name.");
  run(
    "UPDATE exports SET status=?,error=? WHERE filename=? AND author=?",
    b.ok === true ? "Download requested · save unconfirmed" : "Failed",
    b.ok === true ? null : "Download interrupted. Retry export.",
    b.filename,
    res.locals.login,
  );
  res.json({});
});

export async function rangeWorkbook(p: Period) {
  const wb = new ExcelJS.Workbook();
  function page(name: string, head: string[], money: number[]) {
    const ws = wb.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    ws.columns = head.map((header, i) => ({ header, width: i ? 19 : 36 }));
    for (const column of money)
      ws.getColumn(column).numFmt = "#,##0.00;[Red](#,##0.00);0.00";
    ws.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    ws.getRow(1).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF993521" },
    };
    return ws;
  }
  const daily = page(
    "Daily totals",
    [
      "Date · " + p.zone,
      "Bills",
      "Sales " + p.currency,
      "Paid",
      "Outstanding",
      "Voided value",
      "Expenses",
      "Est. gross",
      "Est. net",
      "P&L",
      "Status",
      "Gross food",
      "Loyalty discounts",
      "Tax",
      "Service charges",
    ],
    [3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15],
  );
  const row = (d: Period["days"][number] | Period["totals"]) => [
    d.count,
    ...[
      d.sales,
      d.paid,
      d.unpaid,
      d.voidTotal ?? 0,
      d.expense,
      d.gross,
      d.net,
    ].map(decimal),
    d.net === null ? "Incomplete" : "Estimate",
  ];
  const breakdown = (d: Period["days"][number] | Period["totals"]) =>
    [d.subtotal, d.discount, d.tax, d.charge].map(decimal);
  for (const d of p.days)
    daily.addRow([
      d.day,
      ...row(d),
      d.closed ? "Closed" : "Open",
      ...breakdown(d),
    ]);
  daily.addRow([
    p.from + " – " + p.to,
    ...row(p.totals),
    null,
    ...breakdown(p.totals),
  ]).font = { bold: true };
  daily.addRow(["Voided orders", p.totals.voidCount]);
  const pay = page("Payments", ["Method", "Received"], [2]);
  for (const [m, n] of Object.entries(p.payments)) pay.addRow([m, decimal(n)]);
  const products = page(
    "Products",
    ["Dish", "Quantity", "Sales", "Cost", "Sales rank", "Quantity rank"],
    [3, 4],
  );
  const byQty = [...p.products].sort((a, b) => b.qty - a.qty);
  for (const item of p.products)
    products.addRow([
      item.name,
      item.qty,
      decimal(item.amount),
      decimal(item.cost),
      1 + p.products.findIndex((x) => x.amount === item.amount),
      1 + byQty.findIndex((x) => x.qty === item.qty),
    ]);
  const hours = page("Hourly volume", ["Hour · " + p.zone, "Orders"], []);
  p.hours.forEach((n, i) =>
    hours.addRow([String(i).padStart(2, "0") + ":00", n]),
  );
  return wb.xlsx.writeBuffer();
}
journal.post("/range-export", async (req, res) => {
  finalize();
  const p = period(req.body.from, req.body.to);
  check(
    p.revision === req.body.revision,
    "Figures changed. Refresh and review the range before exporting.",
    409,
  );
  const name = "Sales_" + p.from + "_" + p.to + ".xlsx";
  res.attachment(name).send(Buffer.from(await rangeWorkbook(p)));
});
