import { completeVisit, reconcile, staffProgress } from "./loyalty.ts";
import { settings } from "./catalog.ts";
import { audit } from "./audit.ts";
import { Router } from "express";
import { integer, field, check, all, one, run, tx, clock } from "./db.ts";
import { present, finalize, type Stored, selectOrder } from "./orders.ts";
import { transitions } from "../shared/domain.ts";
import { pushReady } from "./push.ts";
export const queue = Router();
// Called inside the status or payment transaction. Verify both predicates
// against the stored row so a client cannot assert readiness or settlement.
export function handOver(id: number, actor: string) {
  check(
    run(
      `UPDATE orders SET status='completed',completed=?
    WHERE id=? AND status='ready' AND EXISTS (
      SELECT 1 FROM bills b WHERE b.sale=orders.id AND b.paid IS NOT NULL AND b.voided IS NULL
      AND NOT EXISTS (SELECT 1 FROM closes c WHERE c.day=b.day)
    )`,
      Date.now(),
      id,
    ).changes === 1,
    "Handover requires a ready, fully paid order on an open day.",
    409,
  );
  completeVisit(id, actor);
  audit(actor, "order.handover", "order", id, "ready", "completed");
}
queue.get("/orders", (_req, res) => {
  finalize();
  const rows = all<Stored>(
    selectOrder +
      `WHERE b.sale IS NOT NULL AND b.voided IS NULL AND (o.status!='completed' OR b.paid IS NULL OR o.id IN (SELECT id FROM orders WHERE status='completed' ORDER BY completed DESC LIMIT 50)) ORDER BY (o.status='completed'),o.completed DESC,o.deadline DESC`,
  );
  const serverNow = Date.now(),
    delayMinutes = settings().delayMinutes;
  res.json(
    rows.map((o) => ({
      ...(res.locals.role === "kitchen"
        ? {
            id: o.id,
            tableName: o.tableName,
            floorName: o.floorName,
            status: o.status,
            notes: o.notes,
            issued: o.issued,
            items: present(o).items.map(
              ({ name, dish, qty, choices, itemNote }) => ({
                name,
                dish,
                qty,
                choices: choices?.map(({ group, name }) => ({ group, name })),
                itemNote,
              }),
            ),
          }
        : { ...present(o, true), loyalty: staffProgress(o.id) }),
      serverNow,
      delayMinutes,
      closed: !!one("SELECT 1 FROM closes WHERE day=?", o.day),
      received: o.day + " " + clock(o.issued!),
    })),
  );
});
queue.post("/status", ({ body: b }, res) => {
  const readyId = tx(() => {
    const id = integer(b.id),
      target = field(b.target);
    const o = one<Stored>(
      selectOrder + "WHERE o.id=? AND b.sale IS NOT NULL",
      id,
    );
    check(o, "Order not found.", 404);
    check(!o.voided, "This bill was voided.", 409);
    if (o.status === target) return;
    check(
      transitions[o.status] === target,
      "This order has already changed. Refresh the queue.",
      409,
    );
    if (target === "completed") return handOver(id, res.locals.login);
    audit(res.locals.login, "order.status", "order", id, o.status, target);
    const time = target === "preparing" ? "" : ", " + target + " = ?";
    run(
      "UPDATE orders SET status=?" + time + " WHERE id=?",
      target,
      ...(time ? [Date.now()] : []),
      id,
    );
    if (target === "ready") return id;
  });
  res.json({});
  if (readyId !== undefined)
    void pushReady(readyId).catch(() =>
      console.warn("Pickup push could not be sent."),
    );
});

queue.post(["/cancel", "/correct"], (req, res) => {
  const b = req.body,
    actor = res.locals.login,
    cancel = req.path.toLowerCase().replace(/\/$/, "") === "/cancel";
  check(cancel || res.locals.role === "owner", "Manager required.", 403);
  const reason = field(b.reason, 240);
  check(b.confirm === true, "Confirmation required.");
  tx(() => {
    const id = integer(b.id);
    const o = one<Stored>(
      selectOrder + "WHERE o.id=? AND b.sale IS NOT NULL",
      id,
    );
    check(
      o && !o.voided && !one("SELECT day FROM closes WHERE day=?", o.day),
      "Bill unavailable, voided or closed.",
      409,
    );
    check(
      o.paymentVersion === b.version,
      "Payment changed. Refresh before continuing.",
      409,
    );
    if (cancel) {
      check(
        !o.paid &&
          ["sent", "accepted", "preparing", "ready"].includes(o.status) &&
          o.status === b.status,
        "Only unchanged, unpaid orders awaiting handover can be cancelled.",
        409,
      );
      const at = Date.now();
      run(
        "UPDATE bills SET voided=?,voidBy=?,voidReason=? WHERE sale=?",
        at,
        actor,
        reason,
        id,
      );
      reconcile(id);
      audit(actor, "order.cancel", "order", id, o.status, "cancelled", reason);
      audit(
        actor,
        "bill.void",
        "bill",
        id,
        { number: o.number, amount: o.total },
        { voided: at },
        reason,
      );
      return;
    }
    check(o.paid, "No payment to correct.", 409);
    const reverse = b.reverse === true;
    const method = reverse ? null : field(b.method, 200);
    if (reverse)
      check(
        o.status !== "completed",
        "Collected orders cannot be reversed.",
        409,
      );
    else {
      const methods = settings().methods;
      check(
        method !== o.method &&
          (methods
            ? methods.split(",").includes(method!)
            : method!.length <= 50 && !/[,\r\n]/.test(method!)),
        "Choose a different valid payment method.",
      );
    }
    const previous = {
      paid: o.paid,
      method: o.method,
      cashier: o.cashier,
      amount: o.total,
    };
    run(
      "UPDATE bills SET paid=?,method=?,cashier=?,paymentVersion=paymentVersion+1 WHERE sale=?",
      reverse ? null : o.paid,
      method,
      reverse ? null : o.cashier,
      id,
    );
    if (reverse) reconcile(id);
    audit(
      actor,
      reverse ? "payment.reverse" : "payment.correct",
      "bill",
      id,
      previous,
      reverse
        ? { paid: null, amount: 0, outstanding: o.total }
        : { ...previous, method },
      reason,
    );
  });
  res.json({});
});
