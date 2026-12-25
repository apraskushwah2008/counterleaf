import { fileURLToPath } from "node:url";
import { enroll } from "./enroll.ts";
import { backups } from "./backups.ts";
import { catalog } from "./catalog.ts";
import { orders } from "./orders.ts";
import { guests } from "./guest.ts";
import { queue } from "./queue.ts";
import { live, changes } from "./live.ts";
import { bills } from "./billing.ts";
import { reports } from "./reports.ts";
import { customers } from "./customers.ts";
import { journal } from "./journal.ts";
import { push, pickup } from "./push.ts";
import { servePhoto } from "./photos.ts";
import express, { type ErrorRequestHandler } from "express";
import { tenant, Problem, check } from "./db.ts";
import auth, { authorize, admin, staff, identity, session } from "./auth.ts";
export const app = express();
app.disable("x-powered-by");
if (process.env.RENDER === "true") app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  if (req.method === "POST") {
    const origin = req.headers.origin;
    const sameHost =
      !!origin &&
      URL.canParse(origin) &&
      (tenant()
        ? origin === tenant()!.origin
        : new URL(origin).host === req.headers.host);
    check(
      (req.is("application/json") && (!origin || sameHost)) ||
        (["/api/staff/dishes", "/api/staff/invoice"].includes(req.path) &&
          req.is("multipart/form-data") &&
          sameHost),
      "Invalid request.",
      403,
    );
  }
  next();
});
app.use(express.json({ limit: "64kb" }));
app.get(/^\/food\/[a-f0-9]{64}\.webp$/, servePhoto);
app.use("/api", auth, changes, guests, enroll, live, push, orders);
app.use("/api/staff", staff, authorize);
app.use("/api", bills);
app.use(pickup);
app.use(
  "/api/staff",
  admin,
  backups,
  catalog,
  queue,
  reports,
  journal,
  customers,
);
app.use("/api", (_req, res) =>
  res.status(404).json({ error: "Resource unavailable." }),
);

if (
  process.env.NODE_ENV !== "production" ||
  process.env.COUNTERLEAF_PLATFORM !== "1"
) {
  app.get("/staff", (req, res, next) =>
    identity(session(req))
      ? next()
      : res.redirect(tenant() ? "/r/" + tenant()!.slug + "/" : "/"),
  );
  const webRoot =
    process.env.DB_PATH === ":memory:" && process.env.TEST_DIST
      ? "test-results/dist"
      : fileURLToPath(new URL("../../frontend/dist/", import.meta.url));
  app.use(express.static(webRoot, { index: false }));
  app.get(["/", "/staff", "/t/:token", "/o/:token"], (_req, res) =>
    res.sendFile("index.html", { root: webRoot }),
  );
}
const errors: ErrorRequestHandler = (e, _req, res, _next) => {
  const duplicate = String(e.message).includes("UNIQUE constraint");
  if (res.headersSent) {
    _next(e);
    return;
  }
  const status =
    e instanceof Problem
      ? e.status
      : duplicate
        ? 409
        : e.status === 400
          ? 400
          : 500;
  if (status === 500) console.error("Request failed", e.code || e.name);
  res.status(status).json({
    error:
      e instanceof Problem
        ? e.message
        : duplicate
          ? "This entry already exists."
          : "Could not process this request. Check your input and try again.",
  });
};
app.use(errors);
