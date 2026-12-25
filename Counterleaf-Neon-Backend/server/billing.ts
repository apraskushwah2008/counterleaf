import { beforePayment, reconcile, staffProgress } from "./loyalty.ts";
import { Router } from "express";
import PDFDocument from "pdfkit";
import { settings } from "./catalog.ts";
import { fileURLToPath } from "node:url";
import { clock, tx, one, run, integer, check, field, zone } from "./db.ts";
import { owned, present, selectOrder, type Stored } from "./orders.ts";
import { audit } from "./audit.ts";
import { handOver } from "./queue.ts";
import { invoiceLines, type Settings } from "../shared/domain.ts";
export const bills = Router();
function byId(id: number) {
  const o = one<Stored>(
    selectOrder + "WHERE o.id=? AND b.number IS NOT NULL",
    id,
  );
  check(o, "Bill not found.", 404);
  return o;
}
bills.post("/staff/checkout", (req, res) => {
  tx(() => {
    const o = byId(integer(req.body.id)),
      p = staffProgress(o.id);
    check(
      p?.eligible &&
        !p.blocked &&
        !o.paid &&
        !o.voided &&
        !one("SELECT 1 FROM closes WHERE day=?", o.day),
      "Refresh the bill before checkout.",
      409,
    );
    reconcile(o.id, true);
    audit(res.locals.login, "checkout.review", "bill", o.id);
  });
  res.json({});
});
bills.post("/staff/pay", (req, res) => {
  tx(() => {
    const o = byId(integer(req.body.id)),
      method = field(req.body.method, 200);
    check(!o.voided, "This bill was voided.", 409);
    const collect = req.body.handover === true;
    check(
      req.body.handover === undefined || typeof req.body.handover === "boolean",
      "Invalid handover choice.",
    );
    if (o.paid) {
      check(o.method === method, "Payment already recorded.", 409);
      check(
        !collect || o.status === "completed",
        "Payment already recorded. Refresh and confirm handover separately.",
        409,
      );
      return;
    }
    check(
      !one("SELECT day FROM closes WHERE day=?", o.day),
      "Day closed.",
      409,
    );
    check(
      (req.body.version ?? 0) === o.paymentVersion,
      "Payment changed. Refresh and review.",
      409,
    );
    beforePayment(o.id);
    const methods = settings().methods;
    if (methods)
      check(
        methods.split(",").includes(method),
        "Select a configured payment method.",
      );
    else
      check(
        req.body.confirmMethod === true &&
          method.length <= 50 &&
          !/[,\r\n]/.test(method),
        "Confirm the actual counter payment method for this bill.",
      );
    run(
      "UPDATE bills SET paymentVersion=paymentVersion+1,paid=?,method=?,cashier=? WHERE sale=? AND paid IS NULL",
      Date.now(),
      method,
      res.locals.login,
      o.id,
    );
    audit(
      res.locals.login,
      "payment.record",
      "bill",
      o.id,
      null,
      one(
        "SELECT paid,method,cashier,? amount FROM bills WHERE sale=?",
        o.total,
        o.id,
      ),
    );
    if (collect) handOver(o.id, res.locals.login);
  });
  res.json({});
});
export function receipt(row: Stored) {
  const o = present(row),
    s = JSON.parse(row.seller) as Settings;
  const doc = new PDFDocument({
    size: "A4",
    margin: 48,
    info: { Title: o.number! },
  });
  doc.registerFont(
    "regular",
    fileURLToPath(
      import.meta.resolve("@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff"),
    ),
  );
  doc.registerFont(
    "indic",
    fileURLToPath(
      import.meta.resolve("@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-400-normal.woff"),
    ),
  );
  function line(value: string, size = 11, color = "#28231e", width = 499) {
    if (!value) return;
    doc.fontSize(size).fillColor(color);
    const runs = value.match(/[\u0900-\u097f]+|[^\u0900-\u097f]+/g)!;
    runs.forEach((part, i) =>
      doc
        .font(/[\u0900-\u097f]/.test(part) ? "indic" : "regular")
        .text(part, { width, continued: i < runs.length - 1 }),
    );
    doc.moveDown(0.3);
  }
  const amount = (n: number) => s.currency + " " + (n / 100).toFixed(2);
  const red = "#ad3423";
  const right = doc.page.width - 48;
  function rule() {
    doc.moveTo(48, doc.y).lineTo(right, doc.y).strokeColor("#e5d8c8").stroke();
    doc.y += 10;
    doc.x = 48;
  }
  function pair(label: string, value: string, size = 10, color = "#463830") {
    const y = doc.y;
    doc
      .font("regular")
      .fontSize(size)
      .fillColor(color)
      .text(value, right - 190, y, {
        width: 190,
        align: "right",
        lineBreak: false,
      });
    doc.x = 48;
    doc.y = y;
    line(label, size, color, 300);
    doc.y = Math.max(doc.y, y + size * 1.7);
    doc.x = 48;
  }
  const logo = s.invoice?.logo
    ? one<{ image: Uint8Array }>(
        "SELECT image FROM invoice_logos WHERE id=?",
        s.invoice.logo,
      )?.image
    : null;
  function banner() {
    doc.rect(48, 44, right - 48, 4).fill(red);
    doc.y = 60;
    doc.x = 48;
    if (logo) {
      doc.image(Buffer.from(logo), 48, 60, {
        fit: [150, 60],
        valign: "center",
      });
      doc.x = 48;
      doc.y = 130;
    }
    pair("INVOICE", o.number!, 14, red);
  }
  banner();
  line(s.name, 22);
  for (const text of [
    s.address,
    s.contact,
    s.invoice?.email,
    s.invoice?.registration,
  ])
    if (text) line(text, 10);
  doc.y += 7;
  rule();
  line(row.day + "   " + clock(o.issued!) + "   " + zone(), 10);
  line(
    "Order #" + o.id + "   /   " + o.floorName + "   /   " + o.tableName,
    11,
  );
  line(
    row.voided ? "VOID · CANCELLED" : o.paid ? "PAID · " + o.method : "UNPAID",
    11,
    o.paid ? "#245036" : red,
  );
  function heading() {
    if (doc.y > 680) {
      doc.addPage();
      banner();
    }
    const y = doc.y + 6;
    doc.rect(48, y, right - 48, 26).fill("#f7eee2");
    doc
      .font("regular")
      .fontSize(9)
      .fillColor("#49372d")
      .text("ITEM", 58, y + 6)
      .text("QTY", 290, y + 6)
      .text("UNIT", 332, y + 6, { width: 90, align: "right" })
      .text("AMOUNT", 425, y + 6, { width: 112, align: "right" });
    doc.x = 48;
    doc.y = y + 34;
  }
  heading();
  for (const l of o.items) {
    if (doc.y > 695) {
      doc.addPage();
      banner();
      heading();
    }
    const y = doc.y;
    doc
      .font("regular")
      .fontSize(9)
      .fillColor("#352822")
      .text(String(l.qty), 290, y)
      .text(amount(l.price), 318, y, { width: 104, align: "right" })
      .text(amount(l.amount), 425, y, { width: 112, align: "right" });
    doc.x = 58;
    doc.y = y;
    line(l.name, 11, "#28231e", 220);
    doc.x = 48;
    for (const x of l.choices ?? [])
      line(x.group + " - " + x.name + "  +" + amount(x.price), 9, "#68594f");
    if (l.itemNote) line(l.itemNote, 9, "#68594f");
    doc.y += 6;
    rule();
  }
  const charges = invoiceLines(s, o.subtotal - (o.discount ?? 0));
  if (doc.y > 590 - charges.length * 20) {
    doc.addPage();
    banner();
  }
  pair("Subtotal", amount(o.subtotal));
  if (o.reward)
    pair("Loyalty reward (10%)", "-" + amount(o.discount ?? 0), 10, "#245036");
  for (const x of charges) pair(x.label, amount(x.amount));
  doc.y += 4;
  rule();
  pair(row.voided ? "Voided total" : "Total", amount(o.total), 16, red);
  if (row.voided) line("VOID · No payment due", 12, red);
  if (s.invoice?.footer) {
    doc.y += 10;
    line(s.invoice.footer, 10, "#68594f");
  }
  doc.end();
  return doc;
}
bills.get(["/bill/:key", "/staff/bill/:key"], (req, res) => {
  const o = res.locals.login
    ? byId(integer(Number(req.params.key)))
    : owned(String(req.params.key));
  check(o.number, "Bill unavailable.", 404);
  const doc = receipt(o);
  res.set(
    "Content-Disposition",
    (req.query.download ? "attachment" : "inline") +
      '; filename="' +
      o.number +
      '.pdf"',
  );
  res.type("application/pdf");
  doc.pipe(res);
});
