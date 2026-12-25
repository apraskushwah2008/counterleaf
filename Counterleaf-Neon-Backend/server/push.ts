import { tenant } from "./db.ts";
import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import * as webpush from "web-push";
import { check, field, one, run, tx } from "./db.ts";
import { requireVisit } from "./guest.ts";

// Keep the signing identity stable through server restarts and guest expiry.
function identity() {
  const saved = one<webpush.VapidKeys>(
    "SELECT publicKey,privateKey FROM push_identity",
  );
  if (saved) return saved;
  const keys = webpush.generateVAPIDKeys();
  run(
    "INSERT INTO push_identity VALUES(1,?,?)",
    keys.publicKey,
    keys.privateKey,
  );
  return keys;
}

// Subscription URLs are supplied by a browser. Only send to known push services.
function endpointAllowed(endpoint: string) {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.pathname.length > 1 &&
    url.href === endpoint &&
    ([
      "fcm.googleapis.com",
      "updates.push.services.mozilla.com",
      "web.push.apple.com",
    ].includes(url.hostname) ||
      url.hostname.endsWith(".push.apple.com") ||
      url.hostname.endsWith(".notify.windows.com"))
  );
}

export const push = Router();
push.get("/push", requireVisit, (_req, res) => {
  res.json({
    publicKey: identity().publicKey,
    enabled: !!one(
      "SELECT 1 FROM guest_push WHERE guest=?",
      res.locals.visit.digest,
    ),
  });
});
push.post(
  "/push",
  requireVisit,
  rateLimit({ windowMs: 60000, limit: 30 }),
  (req, res) => {
    const guest = res.locals.visit.digest;
    if (req.body?.disable === true) {
      run("DELETE FROM guest_push WHERE guest=?", guest);
      res.json({});
      return;
    }
    // app.ts also verifies that Origin matches the request Host.
    const origin = req.get("origin") || "";
    check(
      origin.startsWith("https://") &&
        URL.canParse(origin) &&
        new URL(origin).origin === origin,
      "Lock-screen alerts require HTTPS.",
    );
    const endpoint = field(req.body?.endpoint, 4096);
    const auth = field(req.body?.keys?.auth, 32);
    const p256dh = field(req.body?.keys?.p256dh, 100);
    check(
      endpointAllowed(endpoint),
      "This browser’s push service is unsupported.",
    );
    check(
      /^[\w-]{22}$/.test(auth) &&
        /^[\w-]{87}$/.test(p256dh) &&
        Buffer.from(p256dh, "base64url")[0] === 4,
      "Invalid notification subscription.",
    );
    const subject = process.env.PUSH_CONTACT || origin;
    check(
      /^mailto:[^\s@]+@[^\s@]+$/.test(subject) ||
        (subject.startsWith("https://") && URL.canParse(subject)),
      "Check the notification contact.",
    );
    tx(() => {
      identity();
      run(
        "DELETE FROM guest_push WHERE guest=? OR endpoint=?",
        guest,
        endpoint,
      );
      run(
        "INSERT INTO guest_push VALUES(?,?,?,?,?)",
        guest,
        endpoint,
        auth,
        p256dh,
        subject,
      );
    });
    res.json({});
  },
);

type Destination = {
  guest: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  subject: string;
  expires: number;
};
export const pushDelivery = { send: webpush.sendNotification };
export async function pushReady(id: number) {
  const dest = one<Destination>(
    `SELECT p.*,g.expires FROM orders o JOIN guest_push p ON o.guest=p.guest
     JOIN guest_sessions g ON g.digest=p.guest
     WHERE (g.seatToken IS NULL OR EXISTS(SELECT 1 FROM tables t JOIN floors f ON t.floor=f.id WHERE t.id=o.seat AND t.token=g.seatToken AND t.active AND f.active)) AND o.id=? AND o.status='ready' AND EXISTS (SELECT 1 FROM bills WHERE sale=o.id AND voided IS NULL) AND g.expires>?`,
    id,
    Date.now(),
  );
  if (!dest) return;
  const { endpoint, auth, p256dh, subject } = dest;
  try {
    await pushDelivery.send(
      { endpoint, keys: { auth, p256dh } },
      JSON.stringify({ id, slug: tenant()?.slug }),
      {
        vapidDetails: { subject, ...identity() },
        TTL: Math.min(
          120,
          Math.max(0, Math.floor((dest.expires - Date.now()) / 1000)),
        ),
        urgency: "high",
        topic: "pickup-" + id,
        timeout: 8000,
      },
    );
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410)
      run(
        "DELETE FROM guest_push WHERE guest=? AND endpoint=?",
        dest.guest,
        endpoint,
      );
    else
      console.warn(
        "Pickup push unavailable",
        status ?? "network or subscription error",
      );
  }
}

// Notification clicks never carry order or table secrets in the push payload.
export const pickup = Router();
pickup.get("/t/:key/manifest.webmanifest", (req, res) => {
  const table = one<{ name: string }>(
    "SELECT r.name FROM tables t CROSS JOIN restaurant r WHERE t.token=? AND t.active",
    req.params.key,
  );
  check(table, "Table unavailable.", 404);
  const start =
    (tenant() ? "/r/" + tenant()!.slug : "") + "/t/" + req.params.key;
  res.type("application/manifest+json").send(
    JSON.stringify({
      name: table.name || "Counterleaf",
      short_name: table.name || "Counterleaf",
      start_url: start,
      id: start,
      scope: "/",
      display: "standalone",
      theme_color: "#bd3522",
      background_color: "#fffaf0",
      icons: [192, 512].map((size) => ({
        src: "/pickup-" + size + ".png",
        sizes: size + "x" + size,
        type: "image/png",
      })),
    }),
  );
});
pickup.get("/pickup/:id", requireVisit, (req, res) => {
  const row = one<{ token: string; seatToken: string }>(
    "SELECT o.token,t.token seatToken FROM orders o JOIN tables t ON t.id=o.seat WHERE o.id=? AND o.guest=?",
    String(req.params.id),
    res.locals.visit.digest,
  );
  check(row, "This order is unavailable. Scan your table QR again.", 404);
  if (tenant())
    check(
      row.seatToken === res.locals.visit.seatToken,
      "Order unavailable.",
      404,
    );
  res.redirect(
    (tenant() ? "/r/" + tenant()!.slug : "") +
      "/o/" +
      row.token +
      "#" +
      row.seatToken,
  );
});
