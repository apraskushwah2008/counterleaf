import { tenant } from "./db.ts";
import { Router, type Request, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { check, one, run, token, digest, field, tx } from "./db.ts";

const lifetime = 10 * 60 * 60 * 1000;
const secure = process.env.SECURE_COOKIE === "true";
const cookie = () =>
  (secure ? "__Host-guest" : "counterleaf_guest") + (tenant()?.id ?? "");
const options = { secure, httpOnly: true, sameSite: "lax" as const, path: "/" };
export type Visit = {
  seatToken: string | null;
  digest: string;
  email: string;
  expires: number;
};
function key(req: Request) {
  const raw = req.headers.cookie
    ?.split(/; */)
    .find((s) => s.startsWith(cookie() + "="))
    ?.slice(cookie().length + 1);
  return raw ? digest(raw) : "";
}
export function visit(req: Request) {
  return one<Visit>(
    "SELECT * FROM guest_sessions WHERE digest=? AND expires>?",
    key(req),
    Date.now(),
  );
}
export function cleanup() {
  run("DELETE FROM loyalty_codes WHERE expires<=?", Date.now());
  run("DELETE FROM guest_sessions WHERE expires<=?", Date.now());
}
const expired =
  "Your visit has ended. Scan the table QR and enter your email again.";
export const requireVisit: RequestHandler = (req, res, next) => {
  const v = visit(req);
  check(v, expired, 401);
  if (tenant()) {
    check(
      v.seatToken && (!req.params.key || v.seatToken === req.params.key),
      "Table unavailable.",
      404,
    );
    context(v.seatToken);
  }
  res.locals.visit = v;
  next();
};
export const checkAccess: RequestHandler = (req, res, next) => {
  const row = one<{ guest: string | null }>(
    "SELECT guest FROM orders WHERE token=?",
    String(req.params.key),
  );
  check(row, "Order not found.", 404);
  if (tenant() || row.guest !== null) {
    const v = visit(req);
    check(
      v && v.digest === row.guest,
      "This order is unavailable in this browser or the 10-hour visit has ended.",
      401,
    );
    if (tenant())
      check(
        v.seatToken &&
          one(
            "SELECT 1 FROM orders o JOIN tables t ON t.id=o.seat JOIN floors f ON f.id=t.floor WHERE o.token=? AND t.token=? AND t.active AND f.active",
            String(req.params.key),
            v.seatToken,
          ),
        "Order unavailable.",
        404,
      );
    res.locals.visit = v;
  }
  next();
};
export const guests = Router();
function context(table: string) {
  const result = one<{ name: string; floorName: string; tableName: string }>(
    `SELECT r.name,f.name floorName,t.name tableName FROM tables t JOIN floors f ON t.floor=f.id CROSS JOIN restaurant r WHERE t.token=? AND t.active AND f.active`,
    table,
  );
  check(result, "Table unavailable. Please ask at the counter.", 404);
  check(result.name, "The menu is being set up. Please ask at the counter.");
  return result;
}
guests.all("/visit/:key", (req, res, next) => {
  if (tenant()) {
    const v = visit(req);
    const pin = cookie() + "_scan";
    const pinned =
      v?.seatToken ||
      req.headers.cookie
        ?.split(/; */)
        .find((c) => c.startsWith(pin + "="))
        ?.slice(pin.length + 1);
    if (pinned && pinned !== req.params.key) {
      check(
        !one(
          "SELECT 1 FROM tables t JOIN floors f ON f.id=t.floor WHERE t.token=? AND t.active AND f.active",
          pinned,
        ),
        "End your current visit before changing tables.",
        404,
      );
      if (v) run("DELETE FROM guest_sessions WHERE digest=?", v.digest);
    }
    context(req.params.key);
    if (req.method === "GET" && (!v || v.seatToken !== req.params.key))
      res.cookie(pin, req.params.key, { ...options, maxAge: 600000 });
    if (req.body?.forget === true) res.clearCookie(pin, options);
  }
  next();
});
guests.get("/visit/:key", (req, res) => {
  const table = context(req.params.key);
  const v = visit(req);
  res.json({
    ...table,
    now: Date.now(),
    guest: v
      ? {
          email: v.email,
          expires: v.expires,
          scope: digest("draft:" + v.digest),
        }
      : null,
  });
});
guests.post(
  "/visit/:key",
  rateLimit({ windowMs: 60000, limit: 90 }),
  (req, res) => {
    if (req.body?.forget === true) {
      run("DELETE FROM guest_sessions WHERE digest=?", key(req));
      res.clearCookie(cookie(), options).json({});
      return;
    }
    const seat = context(String(req.params.key));
    const email = field(req.body?.email, 254).toLowerCase();
    check(
      /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email),
      "Enter a valid email address.",
    );
    const prior = visit(req);
    if (prior?.email === email) {
      res.json({});
      return;
    }
    const raw = token();
    tx(() => {
      const now = Date.now();
      run(
        "INSERT OR IGNORE INTO customers(email,created) VALUES(?,?)",
        email,
        now,
      );
      run(
        "INSERT INTO customer_entries(customer,entered,floorName,tableName) SELECT id,?,?,? FROM customers WHERE email=?",
        now,
        seat.floorName,
        seat.tableName,
        email,
      );
      if (prior) run("DELETE FROM guest_sessions WHERE digest=?", prior.digest);
      run(
        "INSERT INTO guest_sessions VALUES(?,?,?,?)",
        digest(raw),
        email,
        Date.now() + lifetime,
        String(req.params.key),
      );
    });
    res.cookie(cookie(), raw, { ...options, maxAge: lifetime }).json({});
  },
);
guests.all(["/menu/:key", "/watch/menu/:key"], requireVisit);
guests.all(["/order/:key", "/watch/order/:key", "/bill/:key"], checkAccess);
