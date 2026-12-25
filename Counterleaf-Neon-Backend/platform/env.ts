import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
process.env.COUNTERLEAF_PLATFORM = "1";
export const render =
  process.env.RENDER === "true" || !!process.env.RENDER_SERVICE_ID;
export const production = render || process.env.NODE_ENV === "production";
if (production) {
  process.env.NODE_ENV = "production";
  process.env.SECURE_COOKIE = "true";
  if (
    (!process.env.DATABASE_URL && !process.env.PLATFORM_DATA) ||
    !process.env.FRONTEND_ORIGIN
  )
    throw Error("Missing production settings");
}
export const root = resolve(process.env.PLATFORM_DATA || "platform-data");
export const postgres = Boolean(process.env.DATABASE_URL);
if (render && !postgres)
  throw Error(
    "Render requires DATABASE_URL. Use the Neon direct connection string.",
  );
if (postgres && !URL.canParse(process.env.DATABASE_URL!))
  throw Error("Invalid DATABASE_URL");
if (postgres && /-pooler\./.test(new URL(process.env.DATABASE_URL!).hostname))
  throw Error("Disable Neon connection pooling for DATABASE_URL.");
if (!postgres) mkdirSync(root, { recursive: true, mode: 0o700 });
export const port = Number(process.env.PORT || 4100);
export const origin = process.env.FRONTEND_ORIGIN || "http://localhost:" + port;
export const adminOrigin =
  process.env.PLATFORM_ORIGIN ||
  process.env.RENDER_EXTERNAL_URL ||
  (production ? "" : origin);
for (const url of [origin, adminOrigin]) {
  if (
    !URL.canParse(url) ||
    new URL(url).origin !== url ||
    !(production ? url.startsWith("https://") : /^https?:/.test(url))
  )
    throw Error(
      "Set canonical frontend and platform origins without trailing slashes.",
    );
}
process.umask(0o077);
