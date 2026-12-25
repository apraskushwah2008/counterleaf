import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { createHmac, randomInt } from "node:crypto";
import { check, one, run, tx, Problem } from "./db.ts";
import { requireVisit, type Visit } from "./guest.ts";

const secret = process.env.LOYALTY_SECRET ?? "",
  key = process.env.RESEND_API_KEY,
  from = process.env.LOYALTY_FROM;
export const enabled = !!(
  secret.length >= 32 &&
  key &&
  from &&
  process.env.SECURE_COOKIE === "true"
);
const sign = (text: string) =>
  createHmac("sha256", secret).update(text).digest("hex");
export const verified = (visit: string) =>
  !enabled
    ? undefined
    : one<{ member: string }>(
        "SELECT member FROM loyalty_sessions WHERE visit=?",
        visit,
      )?.member;
export const enroll = Router();
export const delivery = {
  async send(email: string, code: string) {
    const result = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: "Verify your Counterleaf visit",
        text:
          "Your rewards code is " +
          code +
          ". It expires in 10 minutes. Do not share it.",
      }),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    await result.body?.cancel();
    if (!result.ok) throw Error();
  },
};
enroll.post(
  "/loyalty/:key",
  requireVisit,
  rateLimit({
    windowMs: 600000,
    limit: 60,
    message: { error: "Too many attempts. Try again later." },
  }),
  async (req, res) => {
    check(
      enabled,
      "Email verification is not configured. You can order normally.",
      503,
    );
    check(
      one(
        "SELECT id FROM tables WHERE token=? AND active",
        String(req.params.key),
      ),
      "Table unavailable.",
      404,
    );
    const v: Visit = res.locals.visit,
      member = sign("email:" + v.email),
      now = Date.now();
    check(
      /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(v.email),
      "Use one plain email address for rewards.",
    );
    if (verified(v.digest)) return res.json({});
    if (req.body.action === "send") {
      const pin = String(randomInt(100000, 1000000));
      const proof = sign(v.digest + ":" + pin);
      tx(() => {
        run("DELETE FROM loyalty_codes WHERE expires<=?", now);
        check(
          !one(
            "SELECT 1 FROM loyalty_codes WHERE member=? AND expires>?",
            member,
            now + 540000,
          ),
          "Wait one minute before requesting another code.",
          429,
        );
        check(
          one<{ n: number }>(
            "SELECT count(*) n FROM loyalty_codes WHERE member=?",
            member,
          )!.n < 4,
          "Too many requests. Try again in ten minutes.",
          429,
        );
        run("UPDATE loyalty_codes SET attempts=0 WHERE visit=?", v.digest);
        run(
          "INSERT INTO loyalty_codes VALUES(?,?,?,?,5)",
          v.digest,
          member,
          proof,
          now + 600000,
        );
      });
      try {
        await delivery.send(v.email, pin);
      } catch {
        throw new Problem(
          "Could not send a code. Try again later or continue ordering.",
          503,
        );
      }
      return res.json({});
    }
    check(
      req.body.action === "verify" &&
        typeof req.body.code === "string" &&
        /^\d{6}$/.test(req.body.code),
      "Enter six digits.",
    );
    const ok = tx(() => {
      const row = one<{ proof: string }>(
        "SELECT proof FROM loyalty_codes WHERE visit=? AND member=? AND expires>? AND attempts>0 ORDER BY expires DESC LIMIT 1",
        v.digest,
        member,
        now,
      );
      check(row, "Code expired or attempts used. Request a new code.", 409);
      if (row.proof !== sign(v.digest + ":" + req.body.code)) {
        run(
          "UPDATE loyalty_codes SET attempts=attempts-1 WHERE proof=?",
          row.proof,
        );
        return false;
      }
      run("INSERT INTO loyalty_sessions VALUES(?,?)", v.digest, member);
      run(
        "INSERT INTO customers(email,created,member) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET member=excluded.member",
        v.email,
        Date.now(),
        member,
      );
      run(
        "INSERT OR IGNORE INTO customer_orders SELECT l.sale,c.id FROM loyalty_orders l JOIN customers c ON l.member=c.member WHERE c.member=?",
        member,
      );
      run("DELETE FROM loyalty_codes WHERE visit=?", v.digest);
      return true;
    });
    check(ok, "Incorrect verification code.");
    res.json({});
  },
);
