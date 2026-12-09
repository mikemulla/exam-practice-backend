const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const { verifyAdminToken } = require("../middleware/authMiddleware");
const { adminLimiter } = require("../middleware/rateLimiter");
const { IMAGE_TYPES, hasImageSignature } = require("../utils/imageFiles");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const TOKEN_RE = /^[a-f0-9]{24}$/;

function publicBackendOrigin(req) {
  const configured = (process.env.BACKEND_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  const proto = req.get("x-forwarded-proto") || req.protocol || "https";
  const host = req.get("x-forwarded-host") || req.get("host") || "exam-practice-backend.onrender.com";
  return `${proto}://${host}`;
}

function createCheckInImageRouter({
  CheckInImage,
  verifyAdmin = verifyAdminToken,
  limiter = adminLimiter,
}) {
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => cb(null, IMAGE_TYPES.has(file.mimetype)),
  }).single("image");

  const receive = (req, res, next) =>
    upload(req, res, (err) => {
      if (!err) return next();
      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? "Image must be 5 MB or smaller."
          : "Couldn't read the image upload.";
      res.status(400).json({ message });
    });

  // List recent uploaded check-in images for 1-click reuse in the composer.
  router.get("/admin/list", verifyAdmin, limiter, async (req, res) => {
    try {
      const origin = publicBackendOrigin(req);
      const rows = await CheckInImage.find()
        .select("token originalName contentType size createdAt")
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();
      res.json({
        images: rows.map((r) => ({
          token: r.token,
          originalName: r.originalName,
          contentType: r.contentType,
          size: r.size,
          createdAt: r.createdAt,
          url: `${origin}/api/check-in-images/${r.token}`,
        })),
      });
    } catch (error) {
      console.error("List check-in images error:", error);
      res.status(500).json({ message: "Couldn't load check-in images." });
    }
  });

  // Upload one JPG/PNG/WebP image for check-in emails. Deduplicates identical uploads by sha256.
  router.post("/admin/upload", verifyAdmin, limiter, receive, async (req, res) => {
    try {
      const file = req.file;
      if (!file) return res.status(400).json({ message: "Choose a JPG, PNG or WebP image." });
      if (!hasImageSignature(file)) {
        return res.status(400).json({ message: "This isn't a valid JPG, PNG or WebP image." });
      }
      const origin = publicBackendOrigin(req);
      const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
      const existing = await CheckInImage.findOne({ sha256 })
        .select("token originalName contentType size createdAt")
        .lean();
      if (existing) {
        return res.json({
          token: existing.token,
          originalName: existing.originalName,
          size: existing.size,
          url: `${origin}/api/check-in-images/${existing.token}`,
          reused: true,
        });
      }
      const token = crypto.randomBytes(12).toString("hex");
      const doc = await CheckInImage.create({
        token,
        data: file.buffer.toString("base64"),
        contentType: file.mimetype,
        size: file.size || file.buffer.length,
        sha256,
        originalName: String(file.originalname || "image").slice(0, 120),
      });
      res.status(201).json({
        token: doc.token,
        originalName: doc.originalName,
        size: doc.size,
        url: `${origin}/api/check-in-images/${doc.token}`,
        reused: false,
      });
    } catch (error) {
      console.error("Upload check-in image error:", error);
      res.status(500).json({ message: "Couldn't upload the image." });
    }
  });

  // Delete an uploaded check-in image.
  router.delete("/admin/:token", verifyAdmin, limiter, async (req, res) => {
    try {
      if (!TOKEN_RE.test(req.params.token || "")) return res.status(400).json({ message: "Invalid image token." });
      await CheckInImage.deleteOne({ token: req.params.token });
      res.json({ ok: true });
    } catch (error) {
      console.error("Delete check-in image error:", error);
      res.status(500).json({ message: "Couldn't delete the image." });
    }
  });

  // Public image endpoint for email clients (Gmail, Apple Mail, Outlook) and admin preview.
  router.get("/:token", async (req, res) => {
    try {
      if (!TOKEN_RE.test(req.params.token || "")) return res.status(404).end();
      const doc = await CheckInImage.findOne({ token: req.params.token }).select("+data contentType").lean();
      if (!doc || !doc.data) return res.status(404).end();
      const buf = Buffer.from(doc.data, "base64");
      res.set("Content-Type", doc.contentType);
      res.set("Cache-Control", "public, max-age=31536000, immutable");
      res.set("Cross-Origin-Resource-Policy", "cross-origin");
      res.send(buf);
    } catch {
      res.status(500).end();
    }
  });

  return router;
}

function createDefaultCheckInImageRouter() {
  return createCheckInImageRouter({
    CheckInImage: require("../models/CheckInImage"),
  });
}

module.exports = { createCheckInImageRouter, createDefaultCheckInImageRouter };
