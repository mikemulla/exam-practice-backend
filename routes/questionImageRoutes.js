const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const { verifyAdminToken } = require("../middleware/authMiddleware");
const { adminLimiter } = require("../middleware/rateLimiter");
const { IMAGE_TYPES, normalizeImageName, isValidImageName, hasImageSignature } = require("../utils/imageFiles");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 20;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Admin-only picture library. Students never call this: they get a question's picture
 * through /api/questions/:id/image, which checks they may see that question.
 */
function createQuestionImageRouter({
  QuestionImage,
  Question,
  verifyAdmin = verifyAdminToken,
  limiter = adminLimiter,
}) {
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
    fileFilter: (_req, file, cb) => cb(null, IMAGE_TYPES.has(file.mimetype)),
  }).array("images", MAX_FILES);

  const receive = (req, res, next) =>
    upload(req, res, (err) => {
      if (!err) return next();
      const message =
        err.code === "LIMIT_FILE_SIZE" ? "Each picture must be 5 MB or smaller."
          : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? `Upload at most ${MAX_FILES} pictures at a time.`
            : "Couldn't read the upload.";
      res.status(400).json({ message });
    });

  // Add many pictures at once. Each gets its file name (or the matching entry in `names`).
  router.post("/admin/batch", verifyAdmin, limiter, receive, async (req, res) => {
    try {
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ message: "Choose JPG, PNG or WebP pictures to upload." });
      let names = [];
      try {
        names = req.body?.names ? JSON.parse(req.body.names) : [];
      } catch {
        return res.status(400).json({ message: "names must be a JSON list." });
      }
      if (!Array.isArray(names)) names = [];
      const overwrite = req.body?.overwrite === "true";

      const results = [];
      for (const [i, file] of files.entries()) {
        const name = normalizeImageName(names[i] || file.originalname);
        const row = { file: file.originalname, name };
        if (!isValidImageName(name)) {
          results.push({ ...row, status: "error", message: "Give it a name using letters, numbers, - or _." });
          continue;
        }
        if (!hasImageSignature(file)) {
          results.push({ ...row, status: "error", message: "This isn't a real JPG, PNG or WebP picture." });
          continue;
        }
        const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
        const same = await QuestionImage.findOne({ sha256 }).select("name").lean();
        if (same) {
          results.push({
            ...row,
            name: same.name,
            status: "duplicate",
            message: same.name === name ? "Already in the library." : `This exact picture is already saved as "${same.name}". Use that name.`,
          });
          continue;
        }
        const taken = await QuestionImage.findOne({ name }).select("_id").lean();
        if (taken && !overwrite) {
          results.push({ ...row, status: "error", message: `"${name}" is already used by a different picture. Rename the file or tick "Replace".` });
          continue;
        }
        const doc = { name, data: file.buffer.toString("base64"), contentType: file.mimetype, size: file.size, sha256, originalName: file.originalname };
        try {
          if (taken) {
            await QuestionImage.updateOne({ _id: taken._id }, { $set: doc });
            results.push({ ...row, status: "replaced" });
          } else {
            await QuestionImage.create(doc);
            results.push({ ...row, status: "added" });
          }
        } catch (error) {
          if (error?.code !== 11000) throw error;
          results.push({ ...row, status: "error", message: "Another upload saved this name or picture at the same moment. Try again." });
        }
      }

      const count = (s) => results.filter((r) => r.status === s).length;
      res.status(201).json({
        results,
        added: count("added"),
        replaced: count("replaced"),
        duplicates: count("duplicate"),
        errors: count("error"),
      });
    } catch (error) {
      console.error("Picture batch upload error:", error);
      res.status(500).json({ message: "Couldn't save the pictures." });
    }
  });

  // List the library with how many questions use each picture.
  router.get("/admin", verifyAdmin, async (req, res) => {
    try {
      const q = normalizeImageName(req.query.q || "");
      const filter = q ? { name: { $regex: escapeRegex(q) } } : {};
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 24, 1), 100);
      const [images, total] = await Promise.all([
        QuestionImage.find(filter).select("name contentType size originalName createdAt").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        QuestionImage.countDocuments(filter),
      ]);
      const usage = images.length
        ? await Question.aggregate([{ $match: { imageName: { $in: images.map((x) => x.name) } } }, { $group: { _id: "$imageName", count: { $sum: 1 } } }])
        : [];
      const used = new Map(usage.map((u) => [u._id, u.count]));
      res.json({ images: images.map((x) => ({ ...x, questions: used.get(x.name) || 0 })), total, page, pages: Math.max(1, Math.ceil(total / limit)) });
    } catch (error) {
      console.error("Picture list error:", error);
      res.status(500).json({ message: "Couldn't load the picture library." });
    }
  });

  // Which of these names are in the library? Used to check a question file before importing.
  router.post("/admin/check", verifyAdmin, async (req, res) => {
    try {
      const names = [...new Set((Array.isArray(req.body?.names) ? req.body.names : []).map(normalizeImageName).filter(Boolean))].slice(0, 1000);
      const found = names.length ? await QuestionImage.find({ name: { $in: names } }).select("name").lean() : [];
      const have = new Set(found.map((x) => x.name));
      res.json({ found: names.filter((n) => have.has(n)), missing: names.filter((n) => !have.has(n)) });
    } catch (error) {
      console.error("Picture check error:", error);
      res.status(500).json({ message: "Couldn't check the picture names." });
    }
  });

  router.get("/admin/:name", verifyAdmin, async (req, res) => {
    try {
      const image = await QuestionImage.findOne({ name: normalizeImageName(req.params.name) }).select("+data contentType name").lean();
      if (!image) return res.status(404).json({ message: "Picture not found." });
      res.json({ name: image.name, imageData: image.data, imageContentType: image.contentType });
    } catch (error) {
      console.error("Picture fetch error:", error);
      res.status(500).json({ message: "Couldn't load the picture." });
    }
  });

  // Pictures still used by questions can't be deleted, so no question loses its picture.
  router.delete("/admin/:name", verifyAdmin, limiter, async (req, res) => {
    try {
      const name = normalizeImageName(req.params.name);
      const inUse = await Question.countDocuments({ imageName: name });
      if (inUse) return res.status(409).json({ message: `${inUse} question${inUse === 1 ? " uses" : "s use"} this picture. Change or delete them first.`, questions: inUse });
      const result = await QuestionImage.deleteOne({ name });
      if (!result.deletedCount) return res.status(404).json({ message: "Picture not found." });
      res.json({ message: "Picture deleted." });
    } catch (error) {
      console.error("Picture delete error:", error);
      res.status(500).json({ message: "Couldn't delete the picture." });
    }
  });

  return router;
}

function createDefaultQuestionImageRouter() {
  return createQuestionImageRouter({ QuestionImage: require("../models/QuestionImage"), Question: require("../models/Question") });
}

module.exports = { createQuestionImageRouter, createDefaultQuestionImageRouter, MAX_FILES };
