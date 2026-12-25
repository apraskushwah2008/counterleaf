import { adminOrigin, origin, production, render } from "./env.ts";
import express, {
  type Request,
  type RequestHandler,
  type ErrorRequestHandler,
} from "express";
import { fileURLToPath } from "node:url";
import { rateLimit } from "express-rate-limit";
import { app } from "../server/app.ts";
import { audit } from "../server/audit.ts";
import {
  one,
  tx,
  run,
  Problem,
  check,
  digest,
  token,
  field,
  scope,
} from "../server/db.ts";
import {
  registry,
  verifyOperator,
  passwordHash,
  event,
  accept,
  invite,
  listing,
  setStatus,
  active,
  get,
  createRestaurant,
} from "./registry.ts";
export const gateway = express();
gateway.disable("x-powered-by");
if (render) gateway.set("trust proxy", 1);
gateway.get("/health", (_, res) =>
  res.set("Cache-Control", "no-store").json({ ok: true }),
);
gateway.use((req, res, next) => {
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  const restaurant = req.path.startsWith("/r/");
  const allowed = restaurant ? origin : adminOrigin;
  const requestOrigin = req.get("origin");
  res.vary("Origin");
  if (production)
    check(
      req.secure && req.headers.host === new URL(adminOrigin).host,
      "HTTPS service required.",
      403,
    );
  if (requestOrigin) {
    check(requestOrigin === allowed, "Origin unavailable.", 403);
    res.set({
      "Access-Control-Allow-Origin": allowed,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Expose-Headers": "Content-Disposition,X-Journal-Filename",
    });
  }
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  if (req.method === "POST")
    check(requestOrigin === allowed, "Invalid origin.", 403);
  next();
});
if (!production)
  gateway.use(
    express.static(
      fileURLToPath(new URL("../../frontend/dist/", import.meta.url)),
      { index: false },
    ),
  );
gateway.use("/r/:slug", (req, res, next) => {
  const t = active(req.params.slug);
  scope.run(t, () => app(req, res, next));
});
gateway.use(express.json({ limit: "12kb" }));
const cookie = production ? "__Host-platform" : "platform";
const cookieOptions = {
  httpOnly: true,
  sameSite: "strict" as const,
  secure: production,
  path: "/",
};
const session = (req: Request) =>
  digest(
    req.headers.cookie
      ?.split(/; */)
      .find((c) => c.startsWith(cookie + "="))
      ?.slice(cookie.length + 1) || "",
  );
const operator: RequestHandler = (req, res, next) => {
  const row = registry
    .prepare("SELECT login FROM operator_sessions WHERE digest=? AND expires>?")
    .get(session(req), Date.now());
  check(row, "Sign in required.", 401);
  res.locals.actor = row.login;
  next();
};
const throttle = rateLimit({
  windowMs: 600000,
  limit: 20,
  message: { error: "Please try later." },
});
gateway.post("/platform/login", throttle, async (req, res) => {
  const login = field(req.body?.login, 64);
  await verifyOperator(login, req.body.password);
  const key = token(),
    maxAge = 8 * 3600000;
  registry
    .prepare("DELETE FROM operator_sessions WHERE digest=? OR expires<=?")
    .run(session(req), Date.now());
  registry
    .prepare("INSERT INTO operator_sessions VALUES(?,?,?)")
    .run(digest(key), login, Date.now() + maxAge);
  event(login, "operator.login");
  res.cookie(cookie, key, { ...cookieOptions, maxAge }).json({ ok: true });
});
gateway.post("/platform/accept", throttle, async (req, res) => {
  const body = req.body;
  check(
    typeof body?.code === "string" && /^[a-f0-9]{64}$/.test(body.code),
    "Invitation unavailable.",
  );
  await accept(
    active(field(body.slug, 50)),
    field(body.login, 64),
    body.password,
    body.code,
  );
  res.json({ ok: true });
});
const asset = (name: string) =>
  fileURLToPath(new URL("./admin/" + name, import.meta.url));
gateway.get(["/platform", "/activate"], (_, res) =>
  res.sendFile(asset("index.html")),
);
gateway.get("/console.js", (_, res) => res.sendFile(asset("console.js")));
gateway.get("/console.css", (_, res) => res.sendFile(asset("console.css")));
gateway.use("/platform", operator);
gateway.post("/platform/logout", (req, res) => {
  registry
    .prepare("DELETE FROM operator_sessions WHERE digest=?")
    .run(session(req));
  res.clearCookie(cookie, cookieOptions).json({ ok: true });
});
gateway.get("/platform/restaurants", (_, res) => res.json(listing()));
gateway.post("/platform/restaurants", (req, res) => {
  const t = createRestaurant(res.locals.actor, req.body);
  res.status(201).json({ slug: t.slug });
});
gateway.post(
  "/platform/restaurants/:slug/admin",
  throttle,
  async (req, res) => {
    const t = active(String(req.params.slug)),
      actor = res.locals.actor;
    const body = req.body ?? {};
    const reset = body.action === "reset";
    check(reset || body.action === "create", "Choose an account action.");
    const login = field(body.login, 64);
    check(body.password === body.confirmPassword, "Passwords do not match.");
    let name = "",
      email = "";
    if (reset) {
      await verifyOperator(actor, body.operatorPassword);
    } else {
      check(
        /^[\w.@+-]{1,64}$/.test(login),
        "Use letters, numbers or . @ + - _ for the username.",
      );
      name = field(body.name);
      email = field(body.email, 254).toLowerCase();
      check(
        /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email),
        "Enter a valid admin email.",
      );
    }
    const hash = await passwordHash(body.password);
    check(
      registry
        .prepare(
          "SELECT 1 FROM operator_sessions WHERE digest=? AND login=? AND expires>?",
        )
        .get(session(req), actor, Date.now()),
      "Sign in again.",
      401,
    );
    const action = reset ? "admin.password.reset" : "admin.create";
    scope.run(t, () =>
      tx(() => {
        if (reset) {
          check(
            run(
              "UPDATE staff SET hash=? WHERE login=? AND role='owner'",
              hash,
              login,
            ).changes,
            "Owner account unavailable.",
            404,
          );
          run("DELETE FROM sessions WHERE login=?", login);
        } else {
          check(
            !one("SELECT 1 FROM staff WHERE role='owner'"),
            "Admin already configured.",
            409,
          );
          check(
            !one("SELECT 1 FROM staff WHERE login=?", login),
            "Username already taken.",
            409,
          );
          run(
            "INSERT INTO staff(login,hash,role) VALUES(?,?,'owner')",
            login,
            hash,
          );
          run(
            "INSERT INTO admin_profiles(login,name,email) VALUES(?,?,?)",
            login,
            name,
            email,
          );
          run("DELETE FROM setup_invite");
        }
        audit("platform/" + actor, action, "staff", login);
      }),
    );
    event(actor, action, t.id);
    res.json({ ok: true });
  },
);
gateway.post(
  "/platform/restaurants/:slug/invite",
  throttle,
  async (req, res) => {
    const mode = await invite(
      res.locals.actor,
      active(String(req.params.slug)),
      field(req.body.email, 254).toLowerCase(),
    );
    res.json({ delivery: mode });
  },
);
gateway.post("/platform/restaurants/:slug/status", (req, res) => {
  check(typeof req.body?.active === "boolean", "Select an active status.");
  setStatus(res.locals.actor, get(req.params.slug), req.body.active);
  res.json({ ok: true });
});
gateway.use((_, res) => res.status(404).json({ error: "Unavailable." }));
const errors: ErrorRequestHandler = (e, _req, res, next) => {
  if (res.headersSent) return next(e);
  const known = e instanceof Problem;
  res
    .status(known ? e.status : 500)
    .json({ error: known ? e.message : "Unable to complete request." });
};
gateway.use(errors);
