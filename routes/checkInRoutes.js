const express = require("express");
const { verifyAdminToken } = require("../middleware/authMiddleware");
const { ANSWERS, AUTO_KINDS, renderAutoCheckIn, planCheckIns, runCheckIns, checkInResults, verifyAnswerToken } = require("../utils/autoCheckIn");

const isEmail = (v) => typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 200;
const configured = () => Boolean(process.env.BREVO_API_KEY && process.env.EMAIL_FROM_EMAIL);
const SAMPLE = { user: { _id: "000000000000000000000000", fullName: "Ada Obi" }, emailId: "000000000000000000000000" };
const sampleTopic = (kind) => (kind === "stopped" ? null : { id: SAMPLE.emailId, name: "Neonatal jaundice", ...(kind === "week" ? { avg: 45 } : {}) });

function createCheckInRouter(deps) {
  const { CheckInEmail, CheckInSetting, sendEmail, now = () => new Date() } = deps;
  const router = express.Router();
  const run = (opts) => runCheckIns(deps, { now: now(), ...opts });
  const fail = (res, error, message) => {
    console.error("Check-in route error:", error);
    res.status(500).json({ message });
  };

  /* From the buttons in the "What stopped you?" email. No login: the signed link says which email it was. */
  router.post("/answer", async (req, res) => {
    let id;
    try {
      id = verifyAnswerToken(req.body?.token);
    } catch {
      return res.status(400).json({ message: "This link is invalid or has expired." });
    }
    const answer = String(req.body?.answer || "");
    if (!Object.hasOwn(ANSWERS, answer)) return res.status(400).json({ message: "Choose one of the answers." });
    try {
      const set = { answer, answeredAt: now() };
      if (typeof req.body?.note === "string") set.note = req.body.note.trim().slice(0, 500);
      const out = await CheckInEmail.updateOne({ _id: id, kind: "stopped" }, { $set: set });
      // The sample email an admin sends to themselves has no saved row; the page still works for it.
      res.json({ ok: true, answer, saved: Boolean(out.matchedCount) });
    } catch (error) {
      fail(res, error, "Couldn't save your answer. Please try again.");
    }
  });

  router.get("/admin/status", verifyAdminToken, async (_req, res) => {
    try {
      const [setting, results, latest] = await Promise.all([
        CheckInSetting.findOne({ key: "auto" }).lean(),
        checkInResults(deps, { now: now() }),
        CheckInEmail.find({ answer: { $ne: null } }).sort({ answeredAt: -1 }).limit(20).populate("userId", "fullName level").lean(),
      ]);
      res.json({
        configured: configured(),
        on: Boolean(setting?.on),
        lastRunAt: setting?.lastRunAt || null,
        lastSent: setting?.lastSent || 0,
        lastFailed: setting?.lastFailed || 0,
        ...results,
        latest: latest.map((r) => ({ id: String(r._id), name: r.userId?.fullName || "Deleted account", level: r.userId?.level || null, answer: r.answer, note: r.note || "", at: r.answeredAt })),
      });
    } catch (error) {
      fail(res, error, "Couldn't load the check-ins");
    }
  });

  // Who would get one today. Sends nothing.
  router.get("/admin/plan", verifyAdminToken, async (_req, res) => {
    try {
      const { list, waiting } = await planCheckIns(deps, { now: now() });
      res.json({ waiting, list: list.map(({ user, kind, topic }) => ({ id: String(user._id), name: user.fullName, level: user.level, kind, topic: topic?.name || "" })) });
    } catch (error) {
      fail(res, error, "Couldn't work out who is due");
    }
  });

  router.put("/admin/switch", verifyAdminToken, async (req, res) => {
    if (typeof req.body?.on !== "boolean") return res.status(400).json({ message: "Choose on or off" });
    if (req.body.on && !configured()) return res.status(503).json({ message: "Email isn't set up on the server" });
    try {
      await CheckInSetting.updateOne({ key: "auto" }, { $set: { on: req.body.on } }, { upsert: true });
      res.json({ on: req.body.on });
    } catch (error) {
      fail(res, error, "Couldn't change the switch");
    }
  });

  router.get("/admin/preview", verifyAdminToken, (req, res) => {
    const kind = String(req.query.kind || "");
    if (!AUTO_KINDS.includes(kind)) return res.status(400).json({ message: "Choose an email" });
    const { subject, html } = renderAutoCheckIn({ kind, ...SAMPLE, topic: sampleTopic(kind) });
    res.json({ subject, html });
  });

  router.post("/admin/send-test", verifyAdminToken, async (req, res) => {
    const kind = String(req.body?.kind || "");
    const to = String(req.body?.to || "").trim();
    if (!AUTO_KINDS.includes(kind) || !isEmail(to)) return res.status(400).json({ message: "Enter the address to send the test to" });
    if (!configured()) return res.status(503).json({ message: "Email isn't set up on the server" });
    try {
      const mail = renderAutoCheckIn({ kind, ...SAMPLE, topic: sampleTopic(kind) });
      await sendEmail({ to, subject: `[Test] ${mail.subject}`, html: mail.html, text: mail.text });
      res.json({ ok: true });
    } catch (error) {
      console.error("Check-in test email failed:", error);
      res.status(502).json({ message: "The test email couldn't be sent" });
    }
  });

  return { router, run };
}

function createDefaultCheckInRouter() {
  return createCheckInRouter({
    User: require("../models/User"),
    TestResult: require("../models/TestResult"),
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    Question: require("../models/Question"),
    CheckInEmail: require("../models/CheckInEmail"),
    CheckInSetting: require("../models/CheckInSetting"),
    sendEmail: require("../utils/emailClient").sendEmail,
  });
}

module.exports = { createCheckInRouter, createDefaultCheckInRouter };
