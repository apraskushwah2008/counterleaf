import { all, check, dayOf, one, run } from "./db.ts";
import { totals } from "../shared/domain.ts";
import { enabled, verified } from "./enroll.ts";
import { audit } from "./audit.ts";
import { notify, notifyProgress } from "./live.ts";
export function progress(member: string, day = dayOf()) {
  const month = day.slice(0, 7);
  const { count, today } = one<{ count: number; today: number }>(
    "SELECT count(*) count, count(CASE WHEN day=? THEN 1 END) today FROM loyalty_visits WHERE member=? AND substr(day,1,7)=?",
    day,
    member,
    month,
  )!;
  return {
    month,
    count,
    today: !!today,
    next: 6 * (Math.floor(count / 6) + 1),
    eligible: !today && count % 6 === 5,
  };
}
export function guestProgress(visit: string) {
  const member = verified(visit);
  return { enabled, progress: member ? progress(member) : null };
}
export function associate(id: number, visit: string) {
  const member = verified(visit);
  if (member)
    run("INSERT INTO loyalty_orders(sale,member) VALUES(?,?)", id, member);
}
export function rewardAmount(subtotal: number) {
  return Number((BigInt(subtotal) + 5n) / 10n);
}
type Ticket = {
  sale: number;
  member: string;
  day: string;
  reward: number;
  discount: number;
  subtotal: number;
  seller: string;
  paid: number | null;
  completed: number | null;
  voided: number | null;
};
const sql =
  "SELECT l.*,b.day,b.paid,b.voided,o.completed,o.subtotal,o.seller FROM loyalty_orders l JOIN bills b ON l.sale=b.sale JOIN orders o ON o.id=l.sale ";
const ticket = (id: number) => one<Ticket>(sql + "WHERE l.sale=?", id);
function open(t: Ticket) {
  return all<Ticket>(
    sql +
      "WHERE l.member=? AND substr(b.day,1,7)=? AND b.voided IS NULL AND o.completed IS NULL AND NOT EXISTS(SELECT 1 FROM loyalty_visits v WHERE v.member=l.member AND v.day=b.day) ORDER BY b.paid IS NULL,b.issued,l.sale",
    t.member,
    t.day.slice(0, 7),
  );
}
// Call only under BEGIN IMMEDIATE. A paid ticket holds its place until collection or audited reversal.
export function reconcile(id: number, prefer = false) {
  const t = ticket(id);
  if (!t) return;
  const pending = open(t),
    first = pending[0];
  const winner =
    first && progress(first.member, first.day).eligible
      ? prefer && !first.paid
        ? pending.find((x) => x.sale === id)
        : first
      : undefined;
  for (const row of pending) {
    const reward = Number(row.sale === winner?.sale);
    if (row.reward === reward) continue;
    check(!row.paid, "Resolve the earlier payment before continuing.", 409);
    const discount = reward ? rewardAmount(row.subtotal) : 0;
    const amount = totals(row.subtotal - discount, JSON.parse(row.seller));
    run(
      "UPDATE loyalty_orders SET discount=?,reward=? WHERE sale=?",
      discount,
      reward,
      row.sale,
    );
    run(
      "UPDATE orders SET tax=?,charge=?,total=? WHERE id=?",
      amount.tax,
      amount.charge,
      amount.total,
      row.sale,
    );
    run(
      "UPDATE bills SET paymentVersion=paymentVersion+1 WHERE sale=?",
      row.sale,
    );
    audit(
      "system",
      reward ? "reward.reserve" : "reward.release",
      "bill",
      row.sale,
      { discount: row.discount },
      { discount },
    );
    queueMicrotask(() => notify("order/" + row.sale));
  }
}
export function staffProgress(id: number) {
  const t = ticket(id);
  if (!t) return null;
  const state = progress(t.member, t.day);
  // Same-day full-price bills can finish independently. Different dates could change the next ordinal.
  const pending =
    !t.completed && !state.today
      ? open(t).find(
          (o) => o.paid && o.sale !== id && (state.eligible || o.day !== t.day),
        )
      : undefined;
  return { ...state, blocked: pending?.sale };
}
export function beforePayment(id: number) {
  const state = staffProgress(id);
  if (!state) return;
  check(
    !state.blocked,
    "Finish handover or reverse the earlier entry on order #" +
      state.blocked +
      " first.",
    409,
  );
  check(
    !state.eligible || ticket(id)?.reward,
    "Review this bill for the next visit before taking payment.",
    409,
  );
}
export function completeVisit(id: number, actor: string) {
  const t = ticket(id);
  if (!t) return;
  check(
    t.completed && t.paid && !t.voided,
    "Visit requires a completed payment.",
    409,
  );
  const p = progress(t.member, t.day);
  if (p.today) return;
  check(
    p.eligible === !!t.reward,
    "Payment needs review before handover.",
    409,
  );
  run(
    "INSERT INTO loyalty_visits VALUES(?,?,?,?,?)",
    t.member,
    t.day,
    id,
    p.count + 1,
    t.completed,
  );
  audit(actor, "visit.complete", "bill", id, null, {
    day: t.day,
    ordinal: p.count + 1,
    discount: t.discount,
  });
  reconcile(id);
  queueMicrotask(() => notifyProgress(t.member));
}
