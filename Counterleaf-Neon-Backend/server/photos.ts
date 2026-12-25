import type { RequestHandler } from "express";
import multer from "multer";
import sharp from "sharp";
import { maxPhotoBytes } from "../shared/domain.ts";
import { check, one, Problem } from "./db.ts";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: maxPhotoBytes,
    files: 1,
    fields: 1,
    fieldSize: 16384,
  },
}).single("photo");

// Authenticated dish and invoice editors accept multipart data. URL-only edits
// and other staff clients can keep using the original JSON endpoint.
export const readDish: RequestHandler = (req, res, next) => {
  if (!req.is("multipart/form-data")) return next();
  upload(req, res, (error) => {
    if (error?.code === "LIMIT_FILE_SIZE")
      return next(new Problem("Choose a photo up to 8 MB.", 413));
    const invoice = req.path === "/invoice";
    if (error || !req.file) return next(new Problem("Choose one image."));
    try {
      req.body = JSON.parse(invoice ? req.body.invoice : req.body.dish);
      check(req.body && typeof req.body === "object", "Invalid dish.");
    } catch {
      return next(new Problem("Invalid upload details."));
    }
    next();
  });
};

// Decode the actual bytes and keep only a resized, metadata-free image.
export async function preparePhoto(bytes: Buffer, logo = false) {
  try {
    const photo = sharp(bytes, {
      limitInputPixels: 50_000_000,
      failOn: "warning",
    });
    const { format, pages } = await photo.metadata();
    if (!["jpeg", "png", "webp"].includes(format) || (pages ?? 1) > 1)
      throw Error();
    if (logo)
      return await photo
        .rotate()
        .resize(640, 320, { fit: "inside", withoutEnlargement: true })
        .png()
        .toBuffer();
    return await photo
      .rotate()
      .resize(720, 720, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 84 })
      .toBuffer();
  } catch {
    throw new Problem(
      "Choose a valid, still JPG, PNG or WebP photo up to 50 megapixels.",
    );
  }
}

export const servePhoto: RequestHandler = (req, res) => {
  const photo = one<{ image: Uint8Array }>(
    "SELECT image FROM dish_photos WHERE path=?",
    req.path,
  );
  check(photo, "Photo unavailable.", 404);
  res
    .type("image/webp")
    .set("Cache-Control", "private, max-age=3600")
    .send(Buffer.from(photo.image));
};
