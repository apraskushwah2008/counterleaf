import { tenant } from "./db.ts";
import { Router, type Request, type RequestHandler } from "express";
import { scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { rateLimit } from "express-rate-limit";
import { audit } from "./audit.ts";
import { tx, all, check, field, one, run, token, digest } from "./db.ts";
const secure = process.env.SECURE_COOKIE === "true";
const cookie = () =>
  (secure ? "__Host-counter" : "counter") + (tenant()?.id ?? "");
export const session = (req: Request) =>
  digest(
    req.headers.cookie
      ?.split(/; */)
      .find((c) => c.startsWith(cookie() + "="))
      ?.slice(cookie().length + 1) || "",
  );
export const identity = (key: string) =>
  one<{ login: string }>(
    "SELECT login FROM sessions WHERE digest=? AND expires>?",
    key,
    Date.now(),
  )?.login;
export const staff: RequestHandler = (req, res, next) => {
  res.locals.login = identity(session(req));
  check(res.locals.login, "Sign in to continue.", 401);
  res.locals.role = one<{ role: string }>(
    "SELECT role FROM staff WHERE login=?",
    res.locals.login,
  )!.role;
  next();
};
export const authorize: RequestHandler = (req, res, next) => {
  const role = res.locals.role,
    path = req.path;
  const allowed =
    role === "owner" ||
    (req.method === "GET" &&
      (["/catalog", "/orders"].includes(path) ||
        (role === "cashier" &&
          (/^\/bill\/\d+$/.test(path) ||
            /^\/logo\/[a-f0-9]{64}$/.test(path))))) ||
    (req.method === "POST" &&
      ((path === "/status" &&
        (role !== "kitchen" ||
          ["accepted", "preparing", "ready"].includes(req.body.target))) ||
        (role === "cashier" &&
          ["/pay", "/checkout", "/stock", "/cancel"].includes(path))));
  check(allowed, "Your role does not allow this action.", 403);
  next();
};
export async function verify(login: string, password: unknown) {
  check(
    typeof password === "string" && password.length <= 256,
    "Check your credentials.",
  );
  const user = one<{ hash: string }>(
    "SELECT hash FROM staff WHERE login=?",
    login,
  );
  const [salt, hash] = user?.hash.split(":") || [token(), ""];
  const value = (await promisify(scrypt)(password, salt, 64)) as Buffer;
  check(
    user &&
      hash?.length === 128 &&
      timingSafeEqual(value, Buffer.from(hash, "hex")) &&
      one("SELECT 1 FROM staff WHERE login=? AND hash=?", login, user.hash),
    "Incorrect username or password.",
    401,
  );
}
const auth = Router();
auth.post(
  "/login",
  rateLimit({ windowMs: 60000, limit: 12 }),
  async (req, res) => {
    const login = field(req.body.login, 64);
    await verify(login, req.body.password);
    const key = token(),
      maxAge = 12 * 3600000;
    tx(() => {
      audit(login, "login", "staff", login);
      run(
        "DELETE FROM sessions WHERE expires<=? OR digest=?",
        Date.now(),
        session(req),
      );
      run(
        "INSERT INTO sessions VALUES(?,?,?)",
        digest(key),
        login,
        Date.now() + maxAge,
      );
    });
    res
      .cookie(cookie(), key, {
        httpOnly: true,
        sameSite: "strict",
        secure,
        maxAge,
      })
      .json({ login });
  },
);
auth.post("/logout", (req, res) => {
  tx(() => {
    const login = identity(session(req));
    if (login) audit(login, "logout", "staff", login);
    run("DELETE FROM sessions WHERE digest=?", session(req));
  });
  res
    .clearCookie(cookie(), { secure, sameSite: "strict", httpOnly: true })
    .json({});
});
auth.get("/me", (req, res) =>
  res.json({ login: identity(session(req)) || null }),
);
export default auth;

export const admin = Router();
admin.get("/accounts", (_req, res) =>
  res.json(all("SELECT login,role FROM staff ORDER BY login")),
);
admin.post("/accounts", async (req, res) => {
  const login = field(req.body.login, 64),
    role = field(req.body.role),
    pass = req.body.password;
  check(["owner", "cashier", "kitchen"].includes(role), "Choose a role.");
  check(
    login !== res.locals.login,
    "Ask another owner to change your account.",
  );
  const create = req.body.create === true;
  let hash = "";
  if (pass || create) {
    check(
      typeof pass === "string" && pass.length >= 12 && pass.length <= 256,
      "Use a password of 12 to 256 characters.",
    );
    const salt = token();
    hash =
      salt +
      ":" +
      ((await promisify(scrypt)(pass, salt, 64)) as Buffer).toString("hex");
  }
  tx(() => {
    check(identity(session(req)) === res.locals.login, "Sign in again.", 401);
    const before = one<{ role: string }>(
      "SELECT role FROM staff WHERE login=?",
      login,
    );
    check(
      create ? !before : !!before,
      "Account changed. Refresh the staff list.",
      409,
    );
    if (create) run("INSERT INTO staff VALUES(?,?,?)", login, hash, role);
    else
      run(
        "UPDATE staff SET role=?,hash=coalesce(nullif(?,''),hash) WHERE login=?",
        role,
        hash,
        login,
      );
    run("DELETE FROM sessions WHERE login=?", login);
    audit(
      res.locals.login,
      create ? "account.create" : "account.update",
      "staff",
      login,
      before,
      { role, credentialsChanged: !!hash },
    );
  });
  res.json({});
});
admin.get("/audit", (req, res) => {
  const day = field(req.query.day ?? "", 10, true),
    action = field(req.query.action ?? "", 60, true);
  const order = field(req.query.order ?? "", 12, true);
  const before = Number(req.query.before || Number.MAX_SAFE_INTEGER);
  check(Number.isSafeInteger(before), "Invalid page.");
  res.json({
    actions: all("SELECT DISTINCT action FROM audit ORDER BY action"),
    rows: all(
      "SELECT * FROM audit WHERE (?='' OR day=?) AND (?='' OR action=?) AND (?='' OR (entity IN ('order','bill') AND target=?)) AND id<? ORDER BY id DESC LIMIT 100",
      day,
      day,
      action,
      action,
      order,
      order,
      before,
    ),
  });
});
