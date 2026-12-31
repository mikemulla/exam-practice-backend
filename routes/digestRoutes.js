const express = require("express");
const crypto = require("crypto");
const { verifyAdminToken, verifyUserToken } = require("../middleware/authMiddleware");
const { runWeeklyDigest, loadDigestFor, renderDigestEmail, verifyUnsubscribeToken } = require("../utils/weeklyDigest");
const { loadRecap } = require("../utils/yearCard");

const isEmail = (v) => typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 200;
const configured = () => Boolean(process.env.BREVO_API_KEY && process.env.EMAIL_FROM_EMAIL);

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createDigestRouter(deps) {
  const { User, TestResult, DigestRun, sendEmail, now = () => new Date() } = deps;
  const router = express.Router();
  let running = false;

  const run = async (opts) => {
    if (running) return { busy: true };
    running = true;
    try {
      return await runWeeklyDigest({ User, TestResult, DigestRun, sendEmail, sleep: deps.sleep }, { now: now(), ...opts });
    } finally {
      running = false;
    }
  };

  /* students */
  router.get("/prefs", verifyUserToken, async (req, res) => {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ weeklyDigest: user.weeklyDigest !== false });
  });

  router.put("/prefs", verifyUserToken, async (req, res) => {
    if (typeof req.body?.weeklyDigest !== "boolean") return res.status(400).json({ message: "weeklyDigest must be true or false" });
    await User.updateOne({ _id: req.userId }, { $set: { weeklyDigest: req.body.weeklyDigest } });
    res.json({ weeklyDigest: req.body.weeklyDigest });
  });

  // "See your 2026 recap" on the dashboard.
  router.get("/recap", verifyUserToken, async (req, res) => {
    try {
      res.json(await loadRecap({ User, TestResult }, req.userId, now()));
    } catch (error) {
      console.error("Recap failed:", error.message);
      res.status(500).json({ message: "Couldn't load your recap. Please try again." });
    }
  });

  // From the link in the email: no login needed, the signed link proves who it is.
  router.post("/unsubscribe", async (req, res) => {
    try {
      const userId = verifyUnsubscribeToken(req.body?.token);
      const resubscribe = req.body?.resubscribe === true;
      await User.updateOne({ _id: userId }, { $set: { weeklyDigest: resubscribe } });
      res.json({ ok: true, weeklyDigest: resubscribe });
    } catch {
      res.status(400).json({ message: "This link is invalid or has expired. You can change email settings from your account menu after logging in." });
    }
  });

  /* scheduler (e.g. cron-job.org or GitHub Actions) */
  router.post("/run", async (req, res) => {
    const secret = process.env.DIGEST_CRON_SECRET;
    if (!secret || secret.length < 16 || !safeEqual(req.get("x-cron-secret"), secret)) return res.status(403).json({ message: "Forbidden" });
    if (!configured()) return res.status(503).json({ message: "Email is not configured" });
    const stats = await run({ trigger: "cron" });
    res.json(stats);
  });

  /* admin */
  router.get("/admin/status", verifyAdminToken, async (req, res) => {
    const [subscribed, lastRun] = await Promise.all([
      User.countDocuments({ weeklyDigest: { $ne: false } }),
      DigestRun.findOne({ dryRun: false }).sort({ startedAt: -1 }).lean(),
    ]);
    res.json({
      configured: configured(),
      cronSecretSet: Boolean(process.env.DIGEST_CRON_SECRET && process.env.DIGEST_CRON_SECRET.length >= 16),
      autoSchedule: process.env.DIGEST_AUTO !== "off",
      subscribed,
      lastRun,
    });
  });

  router.get("/admin/preview", verifyAdminToken, async (req, res) => {
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!isEmail(email)) return res.status(400).json({ message: "Enter a student's email" });
    const user = await User.findOne({ email }).select("fullName email").lean();
    if (!user) return res.status(404).json({ message: "No student with that email" });
    const data = await loadDigestFor({ TestResult }, user, now());
    const mail = renderDigestEmail(data, { userId: user._id, now: now() });
    res.json({ subject: mail.subject, html: mail.html, data });
  });

  router.post("/admin/send-test", verifyAdminToken, async (req, res) => {
    try {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const to = String(req.body?.to || "").trim();
      if (!isEmail(email) || !isEmail(to)) return res.status(400).json({ message: "Enter the student's email and where to send the test" });
      if (!configured()) return res.status(503).json({ message: "Email is not configured (BREVO_API_KEY / EMAIL_FROM_EMAIL)" });
      const user = await User.findOne({ email }).select("fullName email").lean();
      if (!user) return res.status(404).json({ message: "No student with that email" });
      const mail = renderDigestEmail(await loadDigestFor({ TestResult }, user, now()), { userId: user._id, now: now() });
      await sendEmail({ to, subject: `[Test] ${mail.subject}`, html: mail.html, text: mail.text });
      res.json({ ok: true });
    } catch (error) {
      console.error("Digest test email failed:", error);
      res.status(502).json({ message: error.message || "Sending failed" });
    }
  });

  router.post("/admin/run", verifyAdminToken, async (req, res) => {
    const dryRun = req.body?.dryRun !== false;
    if (!dryRun && !configured()) return res.status(503).json({ message: "Email is not configured" });
    const stats = await run({ trigger: "admin", dryRun });
    res.json(stats);
  });

  return { router, run };
}

function createDefaultDigestRouter() {
  return createDigestRouter({
    User: require("../models/User"),
    TestResult: require("../models/TestResult"),
    DigestRun: require("../models/DigestRun"),
    sendEmail: require("../utils/emailClient").sendEmail,
  });
}

module.exports = { createDigestRouter, createDefaultDigestRouter };
