const express = require("express");
const crypto = require("crypto");
const { verifyUserToken } = require("../middleware/authMiddleware");
const { pushConfigured, runDailyReminders, sendTest } = require("../utils/pushReminders");

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const isB64url = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+=*$/.test(v);

function createPushRouter(deps) {
  const { PushSubscription, TestResult, planFor = null, afterRun = null } = deps;
  const router = express.Router();
  let running = null;
  const run = (opts) => {
    if (!running) {
      running = runDailyReminders({ PushSubscription, TestResult, planFor }, opts)
        .then(async (stats) => (afterRun ? { ...stats, planEmails: await afterRun(opts).catch((error) => ({ error: error.message })) } : stats))
        .finally(() => { running = null; });
    }
    return running;
  };

  // The public half of the key pair; browsers need it to subscribe.
  router.get("/key", (req, res) => {
    if (!pushConfigured()) return res.status(503).json({ message: "Reminders are not available yet" });
    res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
  });

  router.post("/subscribe", verifyUserToken, async (req, res) => {
    const sub = req.body?.subscription;
    const endpoint = sub?.endpoint;
    let url;
    try { url = new URL(endpoint); } catch { url = null; }
    if (!url || url.protocol !== "https:" || endpoint.length > 1000 || !isB64url(sub?.keys?.p256dh, 200) || !isB64url(sub?.keys?.auth, 100)) {
      return res.status(400).json({ message: "Invalid subscription" });
    }
    await PushSubscription.updateOne(
      { endpoint },
      { $set: { userId: req.userId, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, failures: 0 } },
      { upsert: true },
    );
    res.json({ ok: true });
  });

  router.post("/unsubscribe", verifyUserToken, async (req, res) => {
    const endpoint = req.body?.endpoint;
    if (typeof endpoint !== "string" || endpoint.length > 1000) return res.status(400).json({ message: "Invalid endpoint" });
    await PushSubscription.deleteOne({ endpoint, userId: req.userId });
    res.json({ ok: true });
  });

  router.post("/test", verifyUserToken, async (req, res) => {
    if (!pushConfigured()) return res.status(503).json({ message: "Reminders are not available yet" });
    res.json(await sendTest({ PushSubscription }, req.userId));
  });

  // For an outside scheduler (for example cron-job.org) at 7pm Lagos time; wakes the server too.
  router.post("/run", async (req, res) => {
    const secret = process.env.PUSH_CRON_SECRET;
    if (!secret || secret.length < 16 || !safeEqual(req.get("x-cron-secret"), secret)) return res.status(403).json({ message: "Forbidden" });
    if (!pushConfigured()) return res.status(503).json({ message: "Push is not configured" });
    res.json(await run({ now: new Date() }));
  });

  return { router, run };
}

function createDefaultPushRouter() {
  return createPushRouter({
    PushSubscription: require("../models/PushSubscription"),
    TestResult: require("../models/TestResult"),
    planFor: (userId, now) => require("./studyPlanRoutes").reminderFor(userId, now),
    afterRun: (opts) => require("./studyPlanRoutes").runEmails(opts), // study plan emails go out in the same run
  });
}

module.exports = { createPushRouter, createDefaultPushRouter };
